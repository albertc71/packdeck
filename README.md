# Packdeck

![Packdeck: switch your coding agents' skills on and off in profiles](docs/media/banner.png)

Packdeck manages the skills and plugins of AI coding agents, such as Claude Code, Codex and Antigravity, on your own computer. It gathers skills into profiles you switch on and off together, lists every skill you already have, and puts your agents' settings back with one command.

## See it

https://github.com/user-attachments/assets/53f14bc1-fff9-40a3-ae85-5eb54a3e01d2

See the main features in the screenshots under [What it does](#what-it-does).

## Requirements

- Windows, macOS or Linux
- [Node.js](https://nodejs.org/) 22.18 or newer, which runs Packdeck's TypeScript files directly, and the npm that comes with it
- [Git](https://git-scm.com/)

## Quick start

Get the source:

```text
git clone https://github.com/albertc71/packdeck.git
cd packdeck
```

### The packdeck command

```text
npm ci --omit=dev                           # installs the SVG reader for the command
npm link                                    # puts the packdeck command on your PATH
packdeck scan                               # lists the skills your agents already have
packdeck add <github-link-or-folder>        # adds a pack of skills and prints its id
packdeck profile create <profile>
packdeck profile add <profile> --pack <id>
packdeck on <profile>                       # switches the profile's skills on
packdeck restore                            # restores agent settings; reports entries it could not verify
```

If you ran `npm link` in an earlier copy, run it again so the command starts faster.

### The desktop app

```text
cd desktop
npm install
npm start
```

The app and the command share one library, so a profile you make in one shows in the other. Open **Settings → Advanced → Command line** to install or remove a per-user `packdeck` shim backed by the desktop app's headless `--cli` mode (no Node.js or repository clone needed, with Electron's `runAsNode` fuse kept off). [desktop/README.md](desktop/README.md) says how to build its installers and Windows ZIP.

**Windows x64 downloads.** Use the NSIS installer, or extract the entire `Packdeck-<version>-win.zip` to a folder and open `Packdeck.exe` there without installing. Keep the other files beside the executable. The ZIP shares the installed app's user-profile data, `~/.packdeck` library, and agent settings; it does not carry your data with it. Unsigned builds can trigger SmartScreen warnings and can be blocked by Smart App Control.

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

- **Skills, Hooks, Subagents, MCP & Commands hub.** Skills, hooks, subagents, MCP servers, and supported custom commands in one place under a top-level Skills | Hooks | Subagents | MCP | Commands | Third-party plugins | Instructions switcher, sharing card grid and compact list layouts, collapsible Filters popovers, tags, Quick Profile Pills, batch actions, and duplicate-load / shadow warnings with a one-click Deduplicate action. Installed MCP servers are scanned without executing them, redacted on display, and switched reversibly under Packdeck's private ownership record; library MCP servers use hash-bound interactive approval (`packdeck parts allow` or the desktop inspector). Packdeck manages custom Markdown commands for Claude Code, Grok Build, Cursor, and OpenCode, plus Pi prompt templates. It flags duplicates and skill name collisions and switches installed commands reversibly through quarantine. Codex no longer loads its old custom prompt files, so Commands omits them. Packdeck leaves those files alone, and Restore can still recover copies an earlier version quarantined. The read-only Third-party plugins tab lists native plugins across Claude Code, Codex, Grok Build, and Antigravity (on/off state, contributed parts, MCP server names, and Packdeck profile overlaps) without invoking any install CLI, and the read-only Instructions tab inspects global instruction files and modular rules with byte/token weights and side-by-side drift detection.

  <img src="docs/media/screenshot-skills-hub.png" alt="The Skills hub showing agent filters, profiles and skill cards" width="760">

- **Switch a skill for one agent.** On a skill installed for an agent, its agent chip switches it for that agent alone, such as Claude Code. A chip marked with a warning is the exception: its switch moves a shared folder, which also turns the skill off for the other agents that read that folder. A library skill shows each agent's state as a read-only chip. Chips cover only the agents whose folder Packdeck found on this computer. Packdeck then says which agent needs a reload.

- **Profiles that stack.** Each profile has its own switch, and several can be on at once. Switching a profile on or off writes settings, registers plugins and names reload steps only for agents whose folder Packdeck found. A profile holds whole packs or individual skills, hooks, agents, MCP servers, and slash commands, and Packdeck names the item when two profiles that are on hold it. Use **Folder bindings** (or `packdeck bind` and `packdeck use`) to map local directories to profiles inside `~/.packdeck/bindings.json` without writing any files into project repositories; `packdeck use` resolves the deepest bound ancestor directory and switches atomically (exclusively by default, or stacked with `--stack`), while keeping exact-byte approvals and `packdeck restore` unchanged. Bindings stay local on this computer (never included in portable profile exports) and update or clear automatically when an off profile is renamed or deleted. Use **Save current setup** (**Save my current setup** on the first screen) to preview supported active items alongside anything kept local (such as installed MCP servers, installed hooks, per-agent overrides, or duplicate names) before creating an off profile. Use **Export** and **Import** (or `packdeck profile export` and `packdeck profile import`) to move deterministic portable JSON profiles—pack sources with pinned commits, memberships, and tags—between computers without syncing `approvals.json`, `plugin-history.json`, `state.json`, `.code-views`, local paths, or accounts. Imports preview missing packs, skill or part differences, a profile's hooks, subagents, MCP servers, and slash commands that this computer's copy of their pack does not hold, parts whose pack files could not be read for comparison or that sit in a pack folder one computer could not list (export, preview and Apply each name such a folder), and executable parts that need fresh local exact-byte approval, and never auto-fetch or auto-approve. Where two packs of an imported profile bring a slash command, subagent, or MCP server by the same name, the preview asks which pack goes first, since a profile uses the one from the pack it reads first; pick it in the dialog, or with `--use <choice>=<pack>` beside `--apply`. A pack whose MCP server has no yes on this computer yet, or that this computer lacks, can still be picked: the preview marks it. Apply then names the pack that loads the part until the server has a yes, or says the profile cannot be turned on until each pack and skill it names is on this computer. A merge keeps the pack that loads each part the preview does not ask about, and Apply refuses picks that would change one or that predate a change to the packs on this computer.

  <img src="docs/media/screenshot-profiles.png" alt="The Profiles view with the Daily profile enabled and its skills listed" width="760">

- **Batch switching.** Tick several skills, hooks, or subagents and Enable, Disable, tag, or add them to a profile together from the batch toolbar. Batch Enable never auto-approves library hooks or toggles policy-enforced hooks, and a skill whose folder another agent also reads warns on its shared agent chip tooltip before a switch moves that folder.

- **Inspector drawer.** Open a skill to read its files rendered beside the hub; open a hook for Hook Overview, a read-only Check trigger preview (Claude Code `PreToolUse`, `PostToolUse`, and `PostToolUseFailure` event and exact literal, list, and wildcard comparisons, leaving unsupported dialects, regex, and other conditions unevaluated without running the hook), hash-bound Approve/Deny controls, and an interactive preview-first Test Run tab (dialect selector, event presets, editable stdin JSON, scrubbed environment list, scratch vs custom folder toggle, Run/Stop, parsed verdict badge, stdout/stderr, and scratch file diff); or open an agent for Agent Overview (frontmatter, model, tools, and raw prompt). Skill and Agent cards and their Inspector drawers also offer a lightweight **Test in terminal** button to pick any detected harness CLI (`grok`, `claude`, `codex`, `agy`, `pi`, `copilot`, `kimi`, `opencode`) and workspace directory, preview and edit the generated CLI command and pre-filled test prompt, and launch your native OS terminal without embedding a PTY or touching credentials (with one-click **Copy command** fallback when a CLI is absent).

  <img src="docs/media/screenshot-inspector.png" alt="A skill open in the inspector, with its rendered instructions beside the Skills hub" width="760">

- **Command palette.** Ctrl+K searches skills, hooks, subagents, packs, profiles, and actions (including Deduplicate and Plugins/History), and jumps to an inspector or runs an action from the results.

- **Add a pack from a link or folder.** Add link or folder opens a dedicated review dialog with folder browsing, separate from AI Studio. Check choices runs the checks on the chosen skills, and Save to library then adds them.

- **AI Studio.** Writes a request for a new skill or plugin, shows it in full for copying into your own AI app, and checks the reply once you paste it. Send is described in [AI routes and Send](#ai-routes-and-send).

- **Plugins and History.** Open from **Settings → Advanced** or Ctrl+K. Lists what Packdeck is made of, its locked core and local views. Switch a view off, press Apply, and Change set history lists the change with Undo alongside Direct switch receipts.

- **Settings.** Basic settings hold Display, Pack updates, Custom skill folders (with folder browsing), detected Agents with plain-English switching explanations, and Restore settings, which puts Packdeck's settings changes back. Advanced holds Packdeck modules (Plugins and History), Command line, Switching, AI Studio, AI connections, and Diagnostics. Infinitary badges appear only when the Infinitary crew plugin is enabled.

## Keys

Ctrl+K opens the command palette from any view, and Esc closes it. Ctrl+F searches the current view when Skills is open. Ctrl+Plus, Ctrl+Minus and Ctrl+0 zoom the window in, out and back to 100%. On macOS, use Command in place of Ctrl.

## Reference

The rest of this file is the reference: every command, the built-in checks, the AI routes and the folders Packdeck reads and writes. The longest rules are on their own pages:

| Page | What it holds |
| --- | --- |
| [Importing skills](docs/importing-skills.md) | Every source `stage import` takes, and the network, Git and size safeguards |
| [Building with AI](docs/building-with-ai.md) | The reply format, fix replies and saving a build |
| [Review requests](docs/review-requests.md) | What a review request shares, leaves out and hides |
| [Built-in checks in full](docs/built-in-checks.md) | The longer blocker rules, tool servers, how a scan reads files, the prompts |
| [AI routes and Send in detail](docs/ai-routes.md) | Send limits, accounts, and the Claude Code route |
| [Agent commands and Codex plugins](docs/agent-commands.md) | How agent commands are held and stopped, and which Codex plugins are Packdeck's |
| [Plugin parts](docs/plugin-parts.md) | What each agent gets of a plugin's commands, subagents, hooks and tool servers, each part's yes, and how Restore removes them |

### Agents and folders

The `packdeck` command and the desktop app share the same engine.

| Agent or folder | Scans installed skills | Switches profiles |
| --- | --- | --- |
| Claude Code | Yes | Yes |
| Infinitary crew | Shows only: `~/.agents/skills`, `~/.claude/skills`, and enabled user-scope Claude Code plugins | No |
| Codex | Yes | Yes |
| Antigravity | Yes | Existing skills and installed-plugin settings only |
| Grok Build CLI | Yes | Yes |
| Pi | Yes | Skills only |
| GitHub Copilot CLI | Yes | Skills only |
| Kimi Code CLI | Yes | Skills only |
| OpenCode | Yes | Skills only |
| Gemini CLI | No; its MCP servers only | No |
| Shared `~/.agents/skills` | Yes | No |
| Cursor | Yes | No |
| Custom skill folders added in Settings | Yes | No |

Profiles stack: each has its own on/off switch, and a profile can mix single skills from different authors or hold a whole pack.

`packdeck harnesses` lists built-in harnesses and the Agents you registered in Plugins. For each harness it reports whether its own folder exists as a folder (Packdeck does not look for the program), which skill folders it reads, and whether it switches each folder's skills through settings or by moving them. A folder several harnesses read, such as `~/.agents/skills`, is marked shared: it holds one copy that each of them loads. When applying profiles, Packdeck inspects configured user roots and omits any identical skill, hook, or agent from a harness's generated profile plugin if that harness already loads it from a root it reads, warning on broken links, unreadable paths, or executable extension folders. Run `packdeck dedupe --check` to inspect cross-harness overlaps (`--verify-grok` also runs read-only `grok inspect --json`), or `packdeck dedupe --fix` to regenerate Packdeck's profile plugins and Grok plugin toggles without modifying user-owned folders. The command also reports the Infinitary crew badge status, with skill and contributing plugin counts when the reader is on.

Grok Build is switched natively. When a profile is on, Packdeck copies the profile's plugin to `$GROK_HOME/plugins/<name>/` and lists the name under `[plugins].enabled` in `config.toml`; when it is off, the folder goes and the name moves to `[plugins].disabled`. Any `pd-*` plugin enabled in Claude Code that is not active for Grok is explicitly listed in Grok's `[plugins].disabled` so Grok never falls through to Claude Code's `enabledPlugins`. `packdeck setting grok-dedupe smart-omission` (the default) keeps Grok's Claude and Cursor compatibility on while omitting duplicates from Grok's profile plugins; `packdeck setting grok-dedupe disable-compat` additionally sets `[compat.claude]` and `[compat.cursor]` `skills`, `agents` and `hooks` to `false` in `config.toml` (leaving rules and MCP untouched, and restored byte for byte by `packdeck restore`). A skill switched off for Grok is added to `[skills].disabled`. Packdeck never runs `grok plugin install`, `enable` or `disable`.

- Packdeck takes part in Grok only when its home folder exists.
- A plugin folder Packdeck did not publish, one that is a link, or a `plugins` folder that links outside Packdeck's folders is left as it is and named; Packdeck does not enable it.
- A folder Packdeck published is replaced or removed only while it still matches what Packdeck recorded. One edited by hand is left.
- `config.toml` edits change only the items named, in place: layout, comments, line endings and single-quoted entries stay as they were. A file that writes `[plugins]` or `[skills]` as a dotted key or an inline table is not edited, and the switch stops. Restore puts a list back byte for byte while it is still as Packdeck left it; after a later edit it undoes only Packdeck's own items.
- Packdeck rereads `config.toml` just before it writes, so an edit landing in that last moment can still be lost.
- A folder is replaced only after a copy of the new one is complete; the old one is kept aside until the switch's settings are written, and put back if that fails.
- Packdeck publishes only inside `$GROK_HOME`; a `plugins` link that leads anywhere else, even into another folder Packdeck writes to, is refused. A hook or tool server left in a Grok copy after its yes is taken back is named, as for the other agents.

### How a skill is switched

Packdeck keeps a library under `~/.packdeck`. It packages each profile with local copies of its skill files so agents can install it. It does not edit skill files you already have.

| Where the skill is | How a toggle works |
| --- | --- |
| Claude Code | Updates `skillOverrides` in its settings |
| Infinitary crew | No toggle: the badge shows which copy the crew reads. Infinitary controls its reader under Settings → Intelligence → Global instructions and skills. |
| Codex | Updates `[[skills.config]]` in its settings |
| Antigravity's own folder | Updates `skills.json` |
| Grok Build | Adds the skill's name to `[skills].disabled` in `config.toml` |
| Pi | Adds `-<skill folder>` to `skills` in `~/.pi/agent/settings.json` |
| Harnesses or folders without a safe config switch: Cursor, GitHub Copilot CLI, Kimi Code CLI, OpenCode, custom folders, and the shared `~/.agents/skills`, `~/.claude/skills` and `~/.cursor/skills` folders when switched for a harness that cannot do it by settings | Moves eligible skill folders into `~/.packdeck/disabled` and records the move. For a direct link, records and removes only the link. |

A skill is switched only for the agents whose folder Packdeck found, as `packdeck harnesses` reports them; a file where an agent's folder belongs does not count. Switching one for an agent with no folder, such as `packdeck skill off <skill> --harness grok` without `~/.grok`, is refused and changes nothing: Packdeck neither creates that agent's settings nor moves a folder for it, and names only the found agents' reload steps. A folder that no found agent reads shows no switch, though one Packdeck moved earlier can still be switched back on. Two switches need no found agent:

- A skill in a custom folder you added is still switched by moving its folder, since you named that folder yourself.
- A library skill switched for every agent is accepted even when no agent is found. Its switch is kept for every agent and written only into the found agents' settings, so an agent installed later follows it from the next profile switch. Switching a library skill for one named agent is refused when that agent has no folder, or when it is switched off in Plugins.

Before moving a skill or removing its link, Packdeck checks that the skill and its parent folders still match the ones it found during the switch. If a folder was replaced or a parent is a link, the switch stops. Refresh the list and check the folder before trying again. Packdeck still refuses to move a system skill, a folder containing other skills, or the target of an active skill link.

Enable Infinitary crew badges in Plugins, then choose a source in Settings → Agents. **Packdeck switch** assumes Infinitary's switch is on without running Infinitary. **Ask Infinitary** reads that one setting using the local `infinitary-axi` command. If it cannot answer, the badge shows that the switch is unknown. Ask Infinitary cannot answer on Windows; use **Packdeck switch** there. The crew ignores individual agents' skill settings. Another copy can take over after a folder moves; start a new Infinitary task to pick up a change. Project skills and organization policy can override this home view.

When Packdeck edits a settings file, it:

1. backs the file up before the first change;
2. changes only its own entries;
3. re-reads the file just before writing.

Packdeck keeps Windows line endings when it edits Claude Code and Codex settings.

### Restoring your settings

`packdeck restore`:

- first withdraws every [local code plugin](docs/plugins.md#local-code-plugins) permission; if withdrawal fails, it still attempts settings repair and reports the failure;
- puts Packdeck's settings entries back, reporting unverified Codex skill entries it leaves in place for a later retry;
- removes a settings file Packdeck created when nothing but its entries is in it;
- puts back the exact bytes of a settings file that held nothing, only whitespace or `{}` when nothing else is in it;
- preserves the original spacing and line endings of empty `enabledPlugins` and `skillOverrides` objects alongside other Claude Code settings when only Packdeck has edited them;
- restores quarantined folders and links from `~/.packdeck/disabled` (skills, hooks, agents and commands), re-inserts stashed inline hooks from `~/.packdeck/disabled-hooks.json`, and restores stashed or disabled installed MCP server entries recorded in `~/.packdeck/disabled-mcp.json`; unrelated edits elsewhere in the config file are preserved while an unchanged Packdeck-owned entry is restored, and if the owned entry itself was modified, removed, replaced, or its flag changed by hand, Restore reports the conflict and leaves both that entry and its stash in place;
- turns saved profiles off;
- releases individual switches that changed agent settings and keeps the local enablement choices for saved AI Studio copies;
- puts back [settings switches made through a plugin](docs/plugins.md#settings-switches) where the entry still holds what Packdeck wrote, and names the rest;
- uninstalls the Codex profile plugins this Packdeck library installed (see [Installed plugins](#installed-plugins));
- takes back every yes for hooks and tool servers and removes them from the generated plugins it can verify (see [Plugin parts](#plugin-parts));
- removes each MCP server entry that `packdeck mcp translate` wrote, as recorded in `~/.packdeck/translated-mcp.json`: when nothing else changed, it puts back the settings file's earlier bytes or removes the file it created; when you changed something else, it removes only its own entry; and it keeps and names an entry you changed by hand.

Restore also takes away each Grok plugin folder Packdeck published, while it still matches what Packdeck left there, and puts `config.toml` back.

If an earlier Packdeck version recorded Grok plugin paths in `config.toml`, restore refuses without changing settings, because those entries cannot be undone safely.

## Windows code signing policy

Windows release signing is planned through SignPath Foundation after the project is accepted. Local and pull request builds remain unsigned. Release signing requires a protected release tag, a GitHub environment approval and a separate SignPath approval. Maintainers review changes and approve signing requests for releases built from this repository. The Windows release workflow signs only explicitly allowlisted Packdeck binaries, not third-party libraries. Signing does not guarantee a SmartScreen or Smart App Control verdict.

Team roles: committers and reviewers, @albertc71; approvers, @albertc71.

Privacy policy: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## Desktop app

The desktop app in `desktop` runs on Windows, macOS and Linux, and follows the system light or dark theme. See [desktop/README.md](desktop/README.md) to run it and build its installers.

Its window has:

- a sidebar with Profiles, Skills, AI Studio and Settings (Plugins and History open from Settings → Advanced or Ctrl+K; Loadout is hidden by default; enable it under Settings → Display → Loadout view);
- a unified Skills hub, By agent / pack or All Skills, with collapsible Filters popovers, overflow actions, and a card grid or compact list;
- a multi-select batch toolbar;
- a slide-over Inspector drawer for skill files, agents, security, and tags;
- Quick Profile Pills;
- a command palette for finding skills, packs, profiles and actions with Ctrl+K;
- [Ask Packdeck](#ask-packdeck), opened with Ctrl+J or the top bar's Ask Packdeck button, docked beside every view or, with Settings' **Talk panel** set to **Thread in AI Studio**, as a thread there.

Press Ctrl+F in Skills to search the current view. On macOS, use Command in place of Ctrl. **Clear filters** resets the search and filters. **Refresh** in the top bar reloads the library and rescans your agents' skill folders. While a change runs, one status line names it while navigating, search, and the inspector stay usable; only writing actions wait. Turning off all skills or all profiles asks for confirmation, including when you start from the command palette.

A Settings switch, `Batch switch library skills` (`batchLibrarySwitch` in `settings.json`), controls whether batch Enable/Disable also switches library-pack skills.

A library skill's switch, and a batch that includes it, reach every copy with that name in its pack: when a pack holds more than one, the switch shows **All 2 copies** (or however many), and the batch toolbar names the copies it also switches that are not selected. Each agent's state follows how that agent switches skills: Claude Code and Grok Build by skill name, so a skill switched off for them is off for every skill with that name; Codex by each copy's `SKILL.md`; Antigravity by folder name.

Because of that, a library skill's switch can also reach other skills: Claude Code and Grok Build every skill with the same name, and Antigravity every skill in a folder with the same name, whatever that skill is called. The switch then shows **Also in 1 other pack** (or however many), its label and the inspector name each skill it reaches, with its pack and agents, and the batch toolbar counts them before Enable or Disable. When another skill's switch holds a skill off for an agent, the inspector names that skill and says that switching this one on leaves that agent off, and the batch toolbar says so before Enable, unless the same Enable also clears that switch.

Packdeck does not switch a library skill off for Grok Build while a folder Grok Build reads holds another skill with that name that Packdeck does not manage, since Grok Build would switch that one off too. Grok Build's own settings then decide that name. While they leave it on, the skill shows **Grok kept on** instead of off, and its main switch shows what you asked for. While they switch it off, the skill shows Grok off: switching it on takes out an entry Packdeck wrote there, and leaves one it did not write.

The app can add and remove packs, refresh and scan existing agent skills, toggle installed skills per agent, build and switch profiles, tag skills, read skill files, manage installed and library MCP servers (`packdeck mcp`) and slash commands/prompts (`packdeck commands`), add or remove individual hooks, agents, MCP servers, or commands in profiles (`packdeck profile add/remove --hook|--agent|--mcp|--command`), and restore Packdeck's settings changes.

Before removing a pack:

- remove its members from profiles;
- if Packdeck manages an agent settings switch for a skill from that pack, restore settings.

### AI Studio

AI Studio includes [Ask](#ask), a private conversation, [Ask Packdeck](#ask-packdeck) when Settings puts it there, and the [Library Organizer](#improve-fork-and-the-library-organizer) for reviewing duplicates, drift and suggested tags. From the Inspector, [Improve and Fork](#improve-fork-and-the-library-organizer) start a copy without changing the original.

These actions start draft threads:

- builds a skill or plugin with AI;
- mixes a profile (Mix with AI, beside New profile).

**Add link or folder** runs the same review flow inside its own modal dialog (separate from AI Studio, with local folder browsing for full paths or paths starting with `~`).

Each draft thread:

1. shows the whole request before Copy prompt;
2. takes the pasted reply;
3. shows the checks by file and line, with a works-in row per agent;
4. keeps Save off while a blocker stands;
5. offers Add to profile after Save.

Save keeps only the build on screen: if another reply was checked into the draft after it was shown, Save refuses and saves nothing.

A thread stays until you delete it; its draft expires after 24 hours.

Beside Copy prompt, Send takes the request on screen to an agent whose route is ready; its button names the most recently used route that this request can take, and its menu lists every route with its state. While it runs it shows the route, model, elapsed time, stage and Cancel, the text the route has written so far shows under the request, or in a Live tab if Settings chooses one (a build reply lists its files, with a Raw reply switch; thinking sits in a folded Thinking section), and the reply is kept on the thread and checked as a pasted one. A Send you cancel, or that stops before the route finished its reply, keeps the text written so far on the thread as a partial reply never checked, and applies nothing. A complete reply that fails the checks is kept as refused, with the reason. Revise can use Claude Code, Codex or Grok Build. Antigravity takes only build, fix and mix requests. When it asks for a permission during a Send, the question shows under the request with Antigravity's own choices, and the Send waits for your press.

Settings lists each agent's route under AI connections:

- Codex and Grok Build: Connect and Disconnect, showing the sign-in link or device code to open in your own browser;
- Claude Code: whether the installed program is found and signed in, checked again each time Settings opens;
- Antigravity: whether the installed `agy` is found. Packdeck has no sign-in for it.

See [AI routes and Send](#ai-routes-and-send).

### Testing the app

For isolated command, desktop and native package checks, see [Platform checks and result sheet](docs/platform-checks.md).

The repository's `npm test` runs `npm run typecheck` first and stops if the engine has type errors. It includes tests of the desktop panel that build it, so run `npm install` in `desktop` as well as in this folder before running it.

`npm test` runs four test files at once by default. Set `PACKDECK_TEST_CONCURRENCY` to a positive whole number to change it. This limit counts files: on Linux and macOS, independent commands in the timeout tests can wait out their deadlines together.

On Linux, `npm test` also runs the desktop tests' Xvfb launcher against stand-in displays in throwaway namespaces when `Xvfb`, `xauth`, `setpriv`, `unshare`, `mount` and GNU `timeout` 9.5 or later are installed and unprivileged user namespaces are allowed, and skips that check otherwise.

To see whether a change makes the desktop app faster or slower, run this on Linux after installing both folders' packages:

```sh
npm --prefix desktop run measure
```

It builds the commit your branch started from and this checkout with its uncommitted changes, opens the real app at each in turns, and compares the time to start, the time to switch one skill, the memory in use, and the data the window is sent. `--before <commit>` and `--after <commit>` name other versions, `--rounds` takes more readings, `--skills` sets the library's size (200 by default) and `--json <file>` keeps every reading. There is no time limit to pass: a difference is named only when the rounds agree on it, so use more rounds on a busy computer. Both versions use the same made-up library, which is made and opened with no network and with your home folder hidden. Building comes before that and is not isolated: a version runs its own build script as you, and one whose lockfiles differ from this checkout's installs its packages first, so name only versions you trust. It needs Bubblewrap and the programs the Xvfb launcher uses, and takes one to two minutes.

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
packdeck skill off <skill> [--pack <pack>] [--harness <id|all>] [--path <relpath>]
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
packdeck launch-cmd [--skill <name-or-key> [--pack <pack>] [--path <relpath>] | --agent <id-or-name> | <name-or-id>] [--harness <id|agy>] [--cwd <dir>] [--prompt <text>] [--command <cmd>] [--terminal <id>] [--launch --preview-hash <sha256>]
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
packdeck restore
```

For [local code plugins](docs/plugins.md#local-code-plugins), views, skill switches, AI routes and link source parsers written in WebAssembly, only the Linux x64 desktop can approve code. The CLI can inspect, pause, resume or revoke it, and can use an approved route or parser.

Installed skills and status:

```text
packdeck scan
packdeck installed [--harness <id>] [--status on|off|external-off]
packdeck status
packdeck fingerprint
```

Drafts: importing, mixing and building with AI:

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

`packdeck skill on|off` also accepts multiple skill names before flags for bulk toggling, and `--harness all` or `--path <relpath>`.

`packdeck blind-spots` lists skill folders a detected agent does not read, skills past the default description cap, skill lists estimated to run out of room, plugins that ship skills beside an MCP config, and likely competing enabled MCP servers within an agent. Add `--workspace` to include the loadout's supported project overrides or `--json` for the full findings. The audit works before a Packdeck library exists and never starts agents or servers, contacts an endpoint, or changes a file.

The estimate uses the [Claude Code defaults](https://code.claude.com/docs/en/settings-reference#skilllistingmaxdescchars) (1,536 characters for `description` plus `when_to_use`, 1% listing budget) and [Codex skill catalog defaults](https://github.com/openai/codex/blob/main/codex-rs/ext/skills/src/render.rs) (1,024 characters, 2% listing budget). Pass `--context-window` to use your model's size; otherwise Packdeck assumes 200,000 tokens for Claude Code and uses Codex's 8,000-character fallback. Custom settings, paths, formatting and a running session's state can change the actual listing. Codex's 32 KiB `AGENTS.md` instruction limit is separate. MCP overlap is inferred from recognized launch metadata; skills served only through a live MCP connection are unknown, not counted as absent.

`packdeck hooks` and `packdeck agents` scan hooks, extensions, subagents and personas across Claude Code, Grok Build, Codex, Antigravity, Pi, GitHub Copilot CLI, Kimi Code, OpenCode, Cursor, shared `~/.agents/` and library packs. Toggles use each harness's native config where available (Antigravity `hooks.json` `enabled`, Grok `~/.grok/disabled-hooks` and `[subagents.toggle]`, Pi `settings.json` `extensions`), lossless quarantine in `~/.packdeck/disabled` for standalone files and Antigravity `agents/<name>/` folders, and a reversible stash in `~/.packdeck/disabled-hooks.json` for inline JSON/TOML hook entries. Enforced Grok policy hooks (`requirements.toml` / `managed_config.toml` under `/etc/grok` or signed user requirements) cannot be disabled, and library pack hooks still require explicit SHA-256 hash approval (in the desktop Hook Inspector or via `packdeck parts allow`).

`packdeck hooks test <hook-id>` previews the resolved command/argv, plugin root expansions, editable harness-dialect stdin JSON payload (Claude Code, Grok Build, Antigravity, Codex, Cursor, or Copilot), scrubbed environment (stripping keys, tokens, secrets, passwords, auth, and cloud/provider variables unless opted in with `--env-opt-in`), and disposable scratch directory (`~/.packdeck/tmp/hook-test-<uuid>`) without executing anything. Passing `--run --preview-hash <sha256>` (matching the exact hash from preview) executes the hook under Packdeck's process-group / Windows Job Object containment with an enforced timeout (default 30s, max 120s), 256 KiB stdout/stderr caps, harness-accurate verdict parsing, and a scratch file-change diff cleaned up afterward; HTTP hooks remain dry-run unless `--allow-http` is passed, and test runs never write `approvals.json`.

In the desktop Hook Inspector, **Test Run → Saved guardrails** saves the current example input as **Expect allow** or **Expect deny**. Preview the saved cases, then verify them explicitly. On the command line:

```sh
packdeck hooks test <hook-id> --save-case 'Allow status' --expect allow --stdin-file status.json
packdeck hooks test <hook-id> --list-cases
packdeck hooks test <hook-id> --verify
packdeck hooks test <hook-id> --verify --run --preview-hash <guardrail-preview-hash>
packdeck hooks test <hook-id> --remove-case <case-id>
```

Saved guardrails use local command hooks with a hashable file, a fresh scratch folder per case, and no environment overrides or HTTP opt-in. They stay in the local Packdeck home; use example payloads, not credentials or private transcripts. A scratch folder does not sandbox a script. Changed hook bytes or fixtures require a fresh preview. Verification reports the expected and observed verdict for each case and exits with status 1 on a mismatch. A hook error is not a denial. Saving and verifying cases never change hook approvals.

### Translate one MCP server for several agents

Save one JSON spec, for example `linear.json`:

```json
{"name":"linear","transport":"http","url":"https://mcp.linear.app/mcp"}
```

1. Run `packdeck mcp translate linear.json`. Read each destination and its added entry, the tools Packdeck would leave alone, and the preview's SHA-256. Add `--json` for machine-readable output.
2. Run `packdeck mcp translate linear.json --apply` in a terminal. Add `--hash <preview-sha256>` to insist on the earlier preview. Read what will be written and type `yes`. Packdeck refuses to apply from a pipe or if the reviewed bytes changed.
3. Start new agent sessions to load the entries. Use `packdeck mcp list` to inspect them, or `packdeck restore` to remove Packdeck's entries. Restore puts back the original settings bytes when unchanged, preserves other edits, and names any translated entry it cannot match to its journal.

Translation targets detected Claude Code (`.claude.json`), Codex and Grok Build (`config.toml`), Antigravity (`mcp_config.json`), OpenCode (`opencode.jsonc` or `opencode.json`), and Gemini CLI (`.gemini/settings.json`, distinct from Antigravity). It does not write a missing tool's settings or replace a same-name entry. It never launches a server or signs in to an agent.

Use `transport: "stdio"` with `command` (an installed native executable), optional `args` and optional `envVars` (an array of variable names). Packdeck refuses shell wrappers and script files; import script-based MCP servers as a pack instead. Native package runners still need the package-runner setting and a pinned invocation. Settings keep a runner's own name, such as `bunx`, and Packdeck writes it only when that name leads to the runner's own program. For Streamable HTTP, use `transport: "http"`, `url`, and optionally `bearerTokenEnvVar` (the name of a variable for a static bearer token). Use HTTPS except for unauthenticated loopback. Do not put keys in a URL, command, argument, or JSON field. Packdeck never reads the named variables' values. If a target has no supported way to reference them, the preview skips it rather than copying values or dropping authentication.

To inspect an [Agent Plugins](https://agent-plugins.org/specification) folder, use `packdeck add <folder>` and `packdeck parts`, or import it into the desktop library. Packdeck recognises the 1.0 and 1.1 root `plugin.json`, `mcp.json` and `skills/` layout. It lists servers from `mcp.json` separately for approval and requires a new yes when the declaration file changes, even if the parsed entry is the same. Entries that require unsupported root substitutions, working directories, or unsafe launches stay refused. Packdeck does not install native plugins or implement the standard's hook or plugin data runtime.

### Test an agent from the terminal

`packdeck launch-cmd` builds a preview-first CLI test command and pre-filled test prompt for any skill or agent across the eight Infinitary harness CLIs (`grok`, `claude`, `codex`, `agy`, `pi`, `copilot`, `kimi`, `opencode`) without touching credentials or embedding a PTY. Run `packdeck launch-cmd --list-harnesses` to see which CLIs and native terminals are detected, preview a command with `packdeck launch-cmd --skill <name>` or `--agent <id-or-name>`, and pass `--launch --preview-hash <sha256>` to open your native OS terminal (Windows Terminal/PowerShell, macOS iTerm2/Terminal.app, or Linux default terminal; set `PACKDECK_TERMINAL` on Linux to override the terminal emulator) detached in the chosen workspace directory.

`packdeck doctor` audits the agents on this computer in one read-only pass and changes nothing, not even by creating the Packdeck folder. It reports:

- **Plaintext credentials** anywhere in an MCP server's settings, such as `env`, `headers`, OAuth settings, a password or key in an address, or a key in the arguments, such as after `--api-key` or in `--env=NAME=value`. Each is named by its field only: no value, and no part of one, is ever printed. A reference such as `${NAME}`, `$NAME` or `{env:NAME}` is not flagged, and neither is a key file's path.
- **Broken links** at any depth in skill, agent, command, prompt and hook folders, and a whole folder that is a broken link: a link to something that is gone, or a link loop.
- **Drift**: an MCP server defined differently in several agents (command, arguments, address, variable or header names), and a skill whose copies in different folders have different `SKILL.md` text.
- **Overlapping skill descriptions**: pairs whose descriptions share most of their rarer words, which can make an agent pick the wrong skill. This is a note, not a warning; `--threshold` (default 0.6) sets how close a pair must be.
- **Front matter other agents may refuse**: `SKILL.md`, subagent and command files whose front matter is not valid YAML 1.2, such as an unquoted `: ` in a description, `argument-hint: [file] [mode]`, a key given twice, or `yes` for `true`. Some agents accept these and others skip the file. This is a note.
- **Another agent's tool names**: a skill, subagent or command that names tools of Claude Code, Codex or Antigravity, read by another of those three that is on this computer and has no tool of that name. This is a note; other agents' tools are not judged, and text inside code blocks is not read.

A settings file, skill, subagent or command file, or folder it cannot read or parse, or a file too large to read, is named as not checked, which counts as a warning. `--json` prints the report as JSON. With `--check` the command exits with 2 when it finds an error or warning, for use in CI; notes never fail it.

`packdeck trigger test "<request>"` shows which skill each agent would probably pick for a request, and changes nothing. It compares the request's words with the names, descriptions and documented trigger phrases, such as Claude Code's `when_to_use`, of the skills that agent loads, giving rarer words more weight. No model is asked, so an agent's model may still choose differently. Skills that are switched off or replaced by another folder's copy are never picked. A skill set to run only when you type its name is picked only when the request calls it the way that agent documents: `/release-notes` in Claude Code, Antigravity, Grok Build, Copilot and Cursor, `$release-notes` in Codex, and `/skill:release-notes` in Pi and Kimi Code. Equal matches are reported as a tie.

With `--expect <skill>` the command exits with 2 unless at least one agent loads that skill and every agent that loads it picks it alone, so a script or CI can check a description after you edit it. `--agent` limits the test to one agent, such as `claude`. If any skill folder of a tested agent cannot be read, the check fails and says so. Skills in a project folder, skills from plugins you installed in the agent itself, and agents added to Packdeck from a manifest are not included. Packdeck does not read the switches in Kimi Code's `config.toml` or OpenCode's skill permissions, so a skill turned off there can still be named.

Packdeck shows reload or new-session steps only for affected agents when you:

- turn a profile on or off;
- add a skill to a profile that is on;
- remove a profile member;
- switch a skill;
- set `single-skill-switch`;
- restore settings or undo a change in History.

The desktop panel keeps one step per affected agent until you dismiss the notice. Later changes add newly affected agents. Refresh, Scan and changes that need no reload leave pending steps in place.

### Adding packs

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder.

| Link | What `add` reads |
| --- | --- |
| A folder | That folder |
| A skill file | The folder that holds it |
| A commit or a branch | That version |

- Adding the same pack from a different branch is refused.
- Adding the same pack again with `--skills` reads those folders from the copy already on this computer, and refuses if a profile still holds a skill those folders drop.
- A profile cannot hold two skills with the same name. If two profiles that are on hold the same name, `status` names both profiles.

### Updating a pack

In **Settings → Pack updates**, turn on **Allow pack updates**, choose a pack and press **Update**. From the terminal, run `packdeck setting pack-updates on` and then `packdeck update <pack-id>`. Updates are off by default. Enabling them, adding a pack again and switching profiles never check for updates.

Update reads the original folder or link again, following the selected branch or the source’s default branch. An explicit commit stays pinned. Packdeck reports the old and new commits or content fingerprints, or says the copy is current. For a Git source, Packdeck compares the Git trees of the chosen skills. Changes to unrelated folders do not count as updates, but changes to plugin files the pack uses do. Direct adds keep their `--skills` folders and pick up new skills inside them. Staged imports keep the chosen skills and their retained files, not every new skill in the source.

Turn off profiles using the pack and withdraw its hook and tool server approvals first. Update changes the library, not agent settings. Review the new files before approving parts and turning profiles back on. A missing selected skill, a local edit or a failed fetch leaves the pack alone.

Older copies without a saved fingerprint need a matching source or a reproducible Git revision. Packdeck keeps the original direct Git checkout in backups on its first update. If Packdeck cannot verify a copy, keep any local edits separately and import it again. Sources chosen by a code parser need a fresh review through Add link or folder.

### Importing from a link or folder

`packdeck stage import` fetches a public source without an AI connection, inspects its pinned version and shows its skills, license file and recognised plugin components. Saving keeps the commands, subagents, hooks and tool servers of each plugin that holds a chosen skill, as [Importing skills](docs/importing-skills.md) describes.

It takes GitHub links and `owner/repo` shorthand, other public https Git repositories, `.zip`, `.tar.gz` and `.tgz` links, `SKILL.md` links, skills.sh pages, sites with an agent skills index, and plugin `marketplace.json` links. Use `stage folder` for a local folder.

In short:

- It refuses http, ssh, `file` and `git://` links, links with credentials and links that need a sign-in.
- It refuses an address on a loopback, private, link-local or other non-public network.
- Every source keeps the 10,000-file, 100 MB and two-minute limits.
- Packdeck never runs npm, npx or any other package manager, install script or command from a source.

[Importing skills](docs/importing-skills.md) lists every source form and every safeguard.

### Drafts

An import or a mix is first a draft. Inspect a draft before saving; drafts expire after 24 hours. A build is a draft too, but follows the steps in [Build with AI](#build-with-ai).

1. **Stage it** with `stage import`, `stage folder` or `stage mix`. Staged mixes list the whole packs and single skills available from the chosen profiles.
2. **Inspect it** with `packdeck inspect <draft-id>`. In the desktop review, **Capability reach** explains clues about hook events, commands, files, private data, content controlled by others, network access, and references that can change. Packdeck warns when private data, outside content, and network access appear together. This static scan does not run code, predict every behavior, or approve any part. The skill, hook and MCP inspectors show clues for the part you opened. The Skill Inspector also shows a declared `context: fork` and `agent` binding.
3. **Ask your AI.** `request` produces a provider-neutral prompt for copying into your own AI app. Review the request before sharing it. Packdeck sends it only when you run `send` (see [AI routes and Send](#ai-routes-and-send)). An import's own request has no prompt and is for copying.
4. **Save the response** as a JSON file with a `selection` array of the offered codes. For a mix, an optional `name` changes the new profile name.
5. **Validate the response** before confirming. Validation rejects unknown choices, conflicts and changed previews.
6. **Confirm it** with `packdeck confirm <draft-id>`.

Mix requests name every pack, including local folders and private repositories. Each single-skill choice shows the skill name and its pack. Review these names before sharing the request.

After confirming:

- A confirmed import is not activated.
- A confirmed mix creates one new off profile and does not change its sources.
- A plugin with no skills and no commands, subagents, hooks or tool servers is kept in the library and cannot be added to a profile; one with parts can be added whole.

Cancelling:

- While an import is fetching, its draft ID appears on standard error. Cancel that ID from another command to stop the fetch and remove its scratch.
- Cancel reports when the fetch is still stopping.
- Cancel also removes a completed draft.

## Build with AI

`packdeck stage build` starts a draft for a new skill or plugin written by your own AI app, such as one on your AI subscription.

| Option | Meaning |
| --- | --- |
| `--text` | What it should do |
| `--for` | The agents it is for: `claude`, `codex`, `antigravity`, `grok`; all of them when left out |
| `--kind` | `skill` (the default) or `plugin` |

Steps:

1. Run `packdeck stage build --text <request>`.
2. Run `packdeck request <draft-id>`. It prints the whole built-in build prompt with your words and the agents in it, for you to read and copy. On standard error it prints the `packdeck send` command that would send it through a connected AI instead. Packdeck sends it only when you run that command (see [AI routes and Send](#ai-routes-and-send)); the same holds for the fix and review requests below.
3. Save the AI's reply, unchanged, as a JSON file and run `packdeck validate <draft-id> --draft <json-file>`. Packdeck runs the built-in checks on it.
4. Run `packdeck request <draft-id> --fix` to print the fix prompt with the current skill files and findings, and validate its reply. You can repeat that until the checks pass.
5. Save it. Saving writes the checked files, and only those, as new files in a library pack named `built:<name>`. A build draft made through the `packdeck` command counts as agent-made, so you save it as [Build with your own agent](#build-with-your-own-agent) describes. No profile holds it, so it is off until you add it to one.

The reply is one JSON object with a `name`, a `description` and `files`: at most 40 UTF-8 text files, 128 KB each and 512 KB in total. [Building with AI](docs/building-with-ai.md) gives every rule for replies, fix replies and saving.

### Review requests

`packdeck request <draft-id> --review security` or `--review compatibility` prints a review prompt for an import or a build. In short:

- It holds skill files only, in full, as text.
- It leaves out files that are not UTF-8 text, are too large, are credential stores, or hold text that looks like a credential, and names each with the reason.
- It writes your home folder, the Packdeck library folder, the temporary folder and an imported folder as `~`, and other local paths as `<local path>`.
- The printed prompt is exactly what you copy.

[Review requests](docs/review-requests.md) gives every rule. Pass the review reply to `check --review`, as [Built-in checks](#built-in-checks) describes.

## Build with your own agent

Packdeck ships a built-in pack, `builtin:packdeck-tools`, with two skills for your own Claude Code or Codex, on your own AI subscription:

- `packdeck-build` builds a skill or plugin as a Packdeck build draft;
- `packdeck-change` turns what you ask for into a change set and stages it for you to apply in the desktop app, as [Change Packdeck from your agent](#change-packdeck-from-your-agent) describes.

Packdeck carries the pack's text in its own code: adding it uses no network and no package manager.

```text
packdeck add builtin:packdeck-tools
packdeck profile create "Agent tools"
packdeck profile add "Agent tools" --pack builtin:packdeck-tools
packdeck on "Agent tools"
```

The pack is then on like any other profile's, and Claude Code and Codex load both skills once they reload. Packdeck does not deliver them to Antigravity.

- Adding it again leaves an up-to-date copy alone and replaces a copy an older Packdeck added; turn its profile off and on to load the new text.
- Grok Build gets the skills through a switched-on profile that holds them, like Claude Code does.

### What the agent does

Ask your agent for a skill or plugin and it follows `packdeck-build`:

1. it runs `packdeck stage build`;
2. it reads the built-in build prompt with `packdeck request`;
3. it writes the files into a folder;
4. it runs `packdeck validate <draft-id> --folder <folder>` and `packdeck check`;
5. it fixes the findings and tells you the draft is ready for you to review.

`packdeck-build` covers building only:

- The only Packdeck commands it runs are `stage build`, `request`, `validate`, `check` and `inspect`.
- It tells the agent never to run any other, so it never adds, stages, confirms, sends or cancels anything else, switches profiles or packs, or reviews skills from a link or a download.
- It also tells the agent never to install software.

For a review of downloaded files, copy the review request into an AI chat yourself, or use a connection with tools off, as described above and in [AI routes and Send](#ai-routes-and-send).

### `validate --folder`

`validate --folder` reads every plain file under the folder as the reply's files, with the same limits and rules as a JSON reply: at most 40 UTF-8 text files, 128 KB each and 512 KB in total.

- A folder that is a link, or holds a link, a junction or any entry that is not a plain file or folder, is refused, and no file is read through a link.
- A skill folder holds one folder, named for the skill, whose `SKILL.md` front matter gives the description.
- A plugin's name and description come from its `.claude-plugin/plugin.json`, or `plugin.json` at its top.
- A refusal names a file as `files[N]`, its place among the folder's files sorted by path as text, counting from zero.

### Saving an agent-made draft

Every build draft staged or validated through the `packdeck` command, a build or fix reply taken by `packdeck send` included, is marked agent-made, and the mark stays. Packdeck cannot tell an agent from you there: some agents run commands in a terminal, as your editor's agent may.

A person saves an agent-made draft in one of two ways:

| Way | When it works |
| --- | --- |
| Save in the desktop app | Always; it counts as the person's confirmation |
| `packdeck confirm <draft-id>` in an interactive terminal | Only when the desktop app's Settings switch `Save agent drafts from your terminal` is on (`agentDraftSave: "typed-name"` in `settings.json`) |

`packdeck confirm` shows the draft's name, description and number of findings and asks you to type its name.

- A wrong name, or input that ends, saves nothing.
- Your yes holds for the files you were shown: if the agent validates other files meanwhile, nothing is saved.

The switch:

- is off at first;
- is changed only by the desktop app: no `packdeck` command changes it, because your agent could run that command too.

While it is off, `packdeck confirm` refuses an agent-made draft without asking and says to save it in the app. From a shell without a terminal it refuses either way. Either refusal leaves the draft as it was.

A saved agent-made pack records `agentMade` under `builtWithAi`.

Engine callers pass `{ person: true }`, and optionally the preview `hash` the person saw, to confirm one. A caller that asked for a typed name also passes `via: "typed-name"`, which counts only while the switch is on.

This mark keeps an agent from saving its own draft as one of its ordinary steps; it is not a sandbox. A program that runs as you, an agent among them, can change your files, Packdeck's `settings.json` included. With the switch on, an agent that runs commands inside a terminal could type the name.

### Change Packdeck from your agent

Ask your agent to switch something on or off, or to put a skill in a profile or take it out, and it follows `packdeck-change`:

1. it reads the list with `packdeck plugins list --json` and the library with `packdeck list --json`;
2. it writes a [change set](docs/plugins.md#change-sets) file with only what you asked for;
3. it runs `packdeck plugins stage <file>`, and fixes and stages again when Packdeck refuses the set;
4. it tells you the set's steps and that nothing has changed yet.

Staging checks the set as Apply would and keeps it, marked as made by your coding agent, on the change card in the desktop app's Plugins view. A set that touches the locked core, or that the check refuses for any other reason, is not kept. Until you press Apply on its card, nothing else changes. Discard drops it, Undo on its card takes back the applied set while it is the newest in History, and a set nobody applies is dropped after a day.

- Only the desktop app's Apply applies a staged set. No `packdeck` command applies one, because your agent could run that command too.
- Apply applies the set as its card shows it; if the check reads differently by then, nothing changes and the card shows the new check.
- `packdeck-change` runs only `plugins list`, `list`, `plugins check` and `plugins stage`, and tells the agent never to apply, switch, undo, restore, add or remove anything itself.

Like the agent-made mark on build drafts, this keeps your agent from applying its own change as one of its ordinary steps; it is not a sandbox. A program that runs as you can still run `packdeck plugins apply` or change Packdeck's files.

## Plugins

Packdeck keeps one list of what it is made of: views, agents, link sources, warnings, AI routes, prompts, packs and profiles, and a locked core that cannot be switched off. `packdeck plugins` lists it, and the desktop app's Plugins view shows it with a change card and History. A change is a set of operations that Packdeck checks as a whole, applies in one step and can undo with `packdeck plugins undo`.

To add a harness Packdeck does not know, [review an Agent manifest](docs/plugins.md#adding-an-agent). The preview lists its folders and discovered skills. Choose a logo or keep the letter tile, then press Apply.

[Plugins](docs/plugins.md) gives the list, the operations, what each switch does, what Undo restores and when it cannot.

## Plugin parts

A profile that holds a pack whole also carries the pack's plugin parts. Packdeck delivers its generated plugin to Claude Code, Codex and Grok Build, but not Antigravity:

- Commands go to Claude Code as commands; Codex gets each command as a skill.
- Subagents go to Claude Code and Grok Build.
- Hooks and tool servers go to Claude Code, Codex and Grok Build only after their own yes. Approve library hooks by reviewing their full SHA-256 hash in the desktop Hook Inspector or running `packdeck parts allow <part-id>` in a terminal; tool servers require typing a yes in a terminal with `packdeck parts allow <part-id>`. The yes is tied to the hash of the part's entry, the pack files it runs and the program it starts — plus the parsed arguments when POSIX blank splitting changes a hook's effective arguments from legacy whitespace splitting — so a change to any of them needs a new yes while unaffected hooks keep theirs.
- Packdeck refuses a part that starts through a package runner unless Allow package runners is turned on in Settings (off by default, permitting only direct, exact-version-pinned `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations for approval; the yes binds the command and pack files, not the downloaded package or its dependencies, and on Windows `npx` and `pnpm` stay refused as `.cmd` batch files), or runs a program that is neither inside the pack nor installed on this computer. Downloaders and wrappers such as `env` and `cmd` stay refused in all modes.

A profile that holds single skills from a pack carries none of its parts. `packdeck parts` lists every part with its exact command, a remote server's host and its status, and `packdeck parts deny <part-id>` takes a yes back. `packdeck restore` takes back every yes and removes every hook and tool server from the generated plugins it can verify.

[Plugin parts](docs/plugin-parts.md) gives every rule: what each agent is given, front matter declarations, what is refused, how the agents' copies are checked, and what Restore does.

## Built-in checks

Packdeck scans drafts and stores the findings on the draft. Nothing in the source runs during a scan.

| Draft | Scanned when |
| --- | --- |
| Staged import or mix | It is staged, validated and confirmed |
| Build draft | Each time a reply is validated, and when it is confirmed |

`packdeck check` scans again and prints them. A finding names its file, line and skill when it has one, and `blocking` says whether it stops saving the current selection.

### Blockers

Blockers stop `confirm` while they belong to a chosen skill, or to a file `confirm` always keeps, such as the license or the manifests of a source without skills:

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

A tool server started through a package runner such as `npx` or `uvx` is listed under `switchOnBlocked` by default, and Packdeck will not switch it on. When you turn on Allow package runners in Settings (`packdeck setting package-runners on`), direct exact-version-pinned `npx`, `uvx`, `bunx`, `pnpm dlx` and `pipx run` invocations can be reviewed for exact-byte approval while wrappers, downloaders, unpinned versions and non-opt-in runners stay blocked. One started in a way Packdeck cannot follow is listed there too and marked `unverified`. [Tool servers](docs/built-in-checks.md#tool-servers) lists every case.

### More about checks

- Each draft also stores compatibility rules for Claude Code, Codex, Antigravity and Grok Build ([details](docs/built-in-checks.md#compatibility-rules)).
- `packdeck prompts` lists the built-in prompts with their versions, and `packdeck prompts <prompt-id>` prints one in full ([details](docs/built-in-checks.md#prompts)).
- [How a scan reads files](docs/built-in-checks.md#how-a-scan-reads-files) covers links, folder boundaries and skills already on this computer.

### AI review replies

`check --review security --reply <json-file>` or `--review compatibility` adds the findings from an AI reply as advisory findings beside Packdeck's own.

- They never remove, change or downgrade a built-in finding.
- They never change whether the draft is blocked.
- A reply must be a single JSON object of at most 256 KB with only the keys its prompt names; anything else is refused and changes nothing.

## AI routes and Send

`packdeck send` replaces copying a request into your own AI app and pasting its reply. In the desktop app, Send beside Copy prompt does the same steps for the request on screen, using its sha256, and Settings connects and disconnects the Codex and Grok Build accounts the way `packdeck account connect` does.

| Request | Can be sent |
| --- | --- |
| A mix's request | Yes |
| A build draft's build and fix requests | Yes; through Antigravity only when the draft is not a copy of a skill |
| A build draft's review requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| An import's review requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| An import's own request | No: it is a list of choices with no prompt to send |
| AI Studio's revise requests | Yes, through Claude Code, Codex or Grok Build; never Antigravity, because a revised skill's files may be untrusted |
| AI Studio's Library Organizer request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| AI Studio's Ask request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |
| Ask Packdeck's request | Yes, through Claude Code, Codex or Grok Build; never Antigravity |

### Ask

Ask is a private conversation that remembers: each request shows the conversation so far (the last 20 messages) and, unless you untick it, a list of your skills (each name, tags and a short description, with paths and credentials screened out); a Send or a pasted reply keeps the question and the answer on this computer until you press Delete conversation, in a folder only your account can open, beside the sign-ins in Packdeck's accounts folder and never in the library. If that folder is a link or other accounts can open it, Ask reads, writes and deletes nothing and says why. Forget history keeps the thread but leaves what was said so far out of every later request. **Attach a skill** includes readable text files from one selected skill for the next question only. The preview lists what is included and what is left out, and shows the whole request. Packdeck leaves out links, non-text files and possible credentials, and reads at most 128 KiB of attachment content. To check which files belong to the skill, it separately reads up to 128 KiB of local declarations, including declarations inside that folder. If the text it would send changes, Packdeck requires a fresh preview. Ask can suggest switching off an installed skill when a Codex setting identifies that exact file. Ask does not offer switches that affect a name or folder shared by other skills or harnesses. The **Switch off** button names the copy whose Codex setting it changes; **Keep as is** dismisses the suggestion. If Packdeck cannot record the final result, it does not offer the same switch again. Check Skills for the current setting.

### Ask Packdeck

Ask Packdeck changes the [plugin list](#plugins) by talking. Ctrl+J (Command+J on macOS) or the top bar's **Ask Packdeck** button opens it docked beside every view, and closes it again; in a window 1100 px wide or less it floats over the right of the view instead; with Settings' **Talk panel** set to **Thread in AI Studio**, it opens as a thread in AI Studio instead. Its conversations are kept with Ask's, in the same private folder, and each lists only its own.

Each message is a request you read whole before Copy prompt or Send. The request, prompt `change-plan` version 1, holds your message, the conversation so far, each plugin's id, kind, state and one-line description, and the change-set format; it holds no skill file, and local paths are screened out and possible credentials refused as in Ask. The reply is an answer in plain text and at most one change set, within 64 KB; any other reply is refused and nothing is kept.

The change set shows on a change card under the answer: each step of the plugin list's check, with an Agent's folders and the skills found there, and the raw reply folded. **Apply** applies the set exactly as the card shows it, the way the Plugins view does, and **Discard** sets it aside; a refused set names the reason for each refused operation, offers no Apply and changes nothing. After Apply, **Undo** on the card takes the set back while it is still the newest in Plugins' History. Packdeck makes one call with no tools, so the AI never changes anything itself: only your press does. A set may add or remove an [Agent](docs/plugins.md#adding-an-agent) too. Packdeck fetches a logo link in a reply once, when the reply arrives, with the same checks as the Plugins view, and keeps the image with the answer; the card shows it, and a link it could not fetch shows as a letter tile. Later checks and Apply use that kept image and never reach the link again.

### Improve, Fork and the Library Organizer

- **Improve with AI** and **Fork** in the desktop Inspector copy an installed or library skill into a build draft named `<name>-improved` or `<name>-fork`. The original is never written; the thread shows a side-by-side diff against the original's files, naming changed line endings and showing both sides whole, each 500 lines at a time, when a file is too long to line up, and Save adds the result as a new local `built:` pack, switched off without changing any harness settings. Adding the copy to a profile keeps it off until you enable it. Enabling it for one harness makes it available only to that harness in the profile. If the files still match the copy Packdeck prepared, the pack says **Local copy**. If a reply changed them, **Built with AI** credits the reply that produced the saved version, not reviews, earlier versions or byte-identical replies. Packdeck records the verified request digest for a pasted Revise without attributing it to a provider.
- **Organize library** in AI Studio sends one line per skill (an id local to the request, name, agents, tags, description of at most 160 characters with local paths removed, and a 16-hex fingerprint) for one batch of at most 300 skills and 100 KB; Previous batch and Next batch choose which batch is tagged, and the offline audit below scans the library independently. Packdeck names any installed root it could not scan completely and continues with the other roots. A skill with a link or an unreadable or oversized file gets no fingerprint and is left out of the audit. One scan of the skill's files supplies both the fingerprint and a separate exact local revision, within limits of 8 MiB read, depth 8 and 2,000 entries. A skill left out of the audit can still be tagged when that revision fits. A skill whose revision cannot be read in full is left out of tagging too; the request shows how many were left out. No skill file leaves. Packdeck first shows an offline audit: the same fingerprint is a duplicate, the same name with different fingerprints is drift. Only keys from the reviewed request are accepted. File-heavy skills can make batches smaller so Packdeck can recheck the selected files just before saving a reply or applying tags. A checked reply stays with that exact batch when you change batches or restart. An audit update outside the batch does not invalidate the reply. If Packdeck cannot verify a saved reply, it shows a warning and still shows the audit and the new request. Nothing is tagged until you press Apply for the tags you left ticked.

### Sending a request

1. **Read the request.** Run `packdeck request <draft-id>` with the options that request takes: `--text <request>` for a mix, none for a build, or `--fix` or `--review security|compatibility`.
   - A mix's request prints the full request text as `prompt` and its `sha256`.
   - A build, fix or review request prints the prompt itself, followed on standard error by the `packdeck send` command with its sha256.
   - `--json` prints both.
2. **Send it.** Run `packdeck send <draft-id> --agent codex --request <sha256>` with the same options. Packdeck renders the request again and refuses if its sha256 differs, so it sends only the text you read.
   - Once a draft has expired, its request is refused before anything is sent.
   - A mix, fix or review request is also refused once the preview it was made from has changed.
3. **Packdeck sends it and applies the reply.**
   - On Codex and Grok Build, Packdeck makes one streamed call with no tools, with the built-in Send prompt as its system prompt.
   - On Claude Code, it starts the program you installed once for one prompt, with its tools off.
   - On Antigravity, it starts your `agy` once as `agy acp` for one prompt, as its own agent with its own tools, and asks you about each permission it requests. From a command line, run this Send yourself in a terminal.
   - The reply goes through the same step as a pasted one: `validate` for a mix, build or fix reply and `check --review` for a review reply.
   - Packdeck first renders the request again, so a reply is applied only while the draft still shows the request it answers; a reply refused there changes nothing.

A Send is limited to ten minutes, and each reply to the size its paste step takes. Ctrl+C, or `packdeck cancel <draft-id>` from another command, stops a running Send and applies nothing. [AI routes and Send in detail](docs/ai-routes.md) gives the limits and what each applied Send records.

### Routes

`packdeck routes` lists each agent's route and whether it is ready:

| Agent | Route | Default model |
| --- | --- | --- |
| Codex | Your ChatGPT plan, through `chatgpt.com/backend-api/codex/responses` | `gpt-6.1-terra` |
| Grok Build | Your SuperGrok or X plan, through `api.x.ai/v1/responses` | `grok-4.7` |
| Claude Code | Your Claude plan, through the Claude Code program you installed and its own sign-in | `sonnet` |
| Antigravity | Your Google plan, through the `agy` you installed and its own sign-in | Your `agy` setting |

- `--model` asks for another model on the same route.
- The Codex and Grok Build routes are off until you connect an account with Packdeck's own sign-in.
- The Claude Code route uses the sign-in of the program you installed.
- The Antigravity route is ready when `agy` is found. Sign in by running `agy` yourself; Packdeck never reads that sign-in. [The Antigravity route](docs/ai-routes.md#the-antigravity-route) gives what a Send does and what Google's terms ask.
- There is no paid fallback.
- Packdeck never reads the Codex or Grok programs' logins, `~/.pi`, or API-key variables such as `OPENAI_API_KEY` or `XAI_API_KEY`.

### Accounts

| Command | What it does |
| --- | --- |
| `packdeck account connect codex` | Signs in to ChatGPT the way the Codex program does, through the browser |
| `packdeck account connect grok` | Signs in to xAI with a device code |
| `packdeck account list` | Shows each connected account's email and expiry, never a token |
| `packdeck account disconnect <id>` | Removes a connected account |

A local code plugin can also [pick the backend and model](docs/ai-routes.md#code-routes) for a Send, and another can [read a link](docs/importing-skills.md#link-source-parsers) for an import; each shows what it chose before anything is sent or fetched.

[AI routes and Send in detail](docs/ai-routes.md) covers each sign-in, where accounts are kept, and exactly how the Claude Code and Antigravity programs are run.

## Homes

Packdeck follows `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `GROK_HOME` when set, and otherwise uses the agents' default folders. For those three agents, Packdeck finds skills in the selected home's `skills` folder unless you set a skills override. It also follows `GEMINI_CLI_HOME`, the folder that holds Gemini CLI's `.gemini` folder.

These variables point Packdeck at other folders:

| Kind | Variables |
| --- | --- |
| Homes | `PACKDECK_HOME`, `PACKDECK_CLAUDE_HOME`, `PACKDECK_CODEX_HOME`, `PACKDECK_GEMINI_HOME`, `PACKDECK_GEMINI_CLI_HOME`, `PACKDECK_GROK_HOME`, `PACKDECK_PI_HOME` |
| Skills folders | `PACKDECK_CLAUDE_SKILLS`, `PACKDECK_AGENTS_SKILLS`, `PACKDECK_GROK_SKILLS`, `PACKDECK_CODEX_SKILLS`, `PACKDECK_GEMINI_SKILLS`, `PACKDECK_CURSOR_SKILLS`, `PACKDECK_CURSOR_SYSTEM_SKILLS`, `PACKDECK_PI_SKILLS`, `PACKDECK_COPILOT_SKILLS`, `PACKDECK_KIMI_SKILLS`, `PACKDECK_KIMI_CODE_SKILLS`, `PACKDECK_OPENCODE_SKILLS` |
| Accounts | `PACKDECK_ACCOUNTS_HOME` |

- Packdeck changes the home passed to Claude Code commands only when you set `PACKDECK_CLAUDE_HOME`. Codex's plugin install and removal, the only Codex commands Packdeck runs, always run with `CODEX_HOME` set to the Codex home whose settings Packdeck wrote, as that home resolves, whether or not `PACKDECK_CODEX_HOME` is set.
- `PACKDECK_GEMINI_HOME` redirects Packdeck’s Antigravity settings edits. Packdeck does not run `agy` for plugin changes; existing copies may remain active.
- `PACKDECK_GEMINI_CLI_HOME` names Gemini CLI's `.gemini` folder itself, whose `settings.json` receives translated MCP servers; without it, Packdeck uses `.gemini` in `GEMINI_CLI_HOME` or your home folder.
- `PACKDECK_GROK_HOME` (or `GROK_HOME`) selects the Grok home: its `skills` folder is scanned, its `plugins` folder receives the profile plugins and its `config.toml` is edited. `PACKDECK_PI_HOME` (or `PI_CODING_AGENT_DIR`) selects Pi's agent folder.
- Extra folders added in Settings are stored in `customSkillRoots` and scanned alongside the built-in harness folders.
- Use `PACKDECK_REGISTER_CLI=0` to apply settings without invoking the agents.
- The `packdeck` command keeps Node's compiled code in `compile-cache` under the Packdeck home so it starts sooner. You can delete that folder; the next command makes it again.

### Command time limits

Each `git` command Packdeck runs to add a GitHub pack, and each `claude` or `codex` plugin command it runs when it applies or restores settings, is stopped after five minutes and reported as a failure.

- `PACKDECK_COMMAND_TIMEOUT_MS` sets another limit as a whole number of milliseconds above zero; any other value stops Packdeck with an error before it does anything.
- `packdeck stage import` keeps its own two-minute limit for its git commands.

[Agent commands and Codex plugins](docs/agent-commands.md) says how Packdeck holds and stops these commands, and when a Codex plugin counts as Packdeck's.

### Installed plugins

Packdeck switches an installed plugin in Claude Code, Codex, and Antigravity when a profile holds that pack as a whole pack, even beside other members. The installed plugin is on only when a profile that holds only that pack is on, however many times the profile lists it whole.

`single-skill-switch` is off by default, so a profile that holds single skills from the pack does not switch the installed plugin.

- `packdeck setting single-skill-switch on` turns it on: an installed plugin stays off once any profile holds a skill from that pack, unless a profile that holds only that pack is on.
- `status` shows the setting.
- Turning it off restores the previous installed-plugin setting in Claude Code, Codex, and Antigravity when no whole-pack profile still manages it.
- Removing a profile member also restores that setting when no profile still switches the pack; a JSON setting changed since Packdeck wrote it is left alone.

These ask Claude Code to enable or disable plugins; Packdeck does not run Antigravity commands: turning a profile on or off, adding a skill to a profile that is on, removing a profile member, switching a skill, and setting `single-skill-switch`.

For Codex:

- Packdeck installs enabled profile plugins from its local marketplace and switches them in Codex settings.
- `packdeck restore` also uninstalls the Codex profile plugins this Packdeck library installed.
- Restoring Codex installs requires agent commands.

For Grok: Packdeck publishes each switched-on profile plugin to `$GROK_HOME/plugins/` and enables it in `config.toml` itself (see [Agents and folders](#agents-and-folders)). It does not remove any Grok plugins installed by an earlier version.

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

`src` holds the engine and the `packdeck` command (`cli.ts`). `desktop` holds the Electron app: its panel code is in `desktop/src/panel`, and `desktop/scripts/media` records the release media from a scratch home, and `desktop/scripts/measure` holds the speed check. `runner` holds the sandboxed worker that runs local WebAssembly views, in Rust, with its Linux, macOS and Windows launchers. `docs` holds the pages linked above and the media in `docs/media`; `test` holds the tests that `npm test` runs.

## License

[MIT](LICENSE)
