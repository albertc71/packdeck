# Packdeck

![Packdeck: switch your coding agents' skills on and off in profiles](docs/media/banner.png)

Packdeck switches the skills and plugins of your AI coding agents on and off in groups. You put skills into a **profile**, such as Daily or Release, and one switch turns the whole profile on or off. Packdeck runs on your own computer, lists every skill your agents already have, and can put your agents' settings back.

https://github.com/user-attachments/assets/53f14bc1-fff9-40a3-ae85-5eb54a3e01d2

## Install

Download the desktop app from the [latest release](https://github.com/albertc71/packdeck/releases/latest). You also need [Git](https://git-scm.com/).

| Your computer | File to download |
| --- | --- |
| Windows x64 | `Packdeck-Setup-<version>.exe` |
| Mac with Apple silicon | `Packdeck-<version>-arm64.dmg` |
| Linux x64 | `packdeck-desktop_<version>_amd64.deb` for Debian and Ubuntu, or `Packdeck-<version>.AppImage` |

- **On a Mac,** macOS blocks the app the first time you open it. [These steps](docs/install.md#install-the-app-on-a-mac) let it open.
- **On Windows,** you may see a SmartScreen warning. [Windows downloads](docs/install.md#windows-x64-downloads) says why, and has a version that needs no installing.
- **On anything else,** such as a Mac with an Intel chip, [run Packdeck from source](docs/install.md#run-from-source).

## Start

1. Open Packdeck. If your agents already have skills, it shows which agent has which skill.
2. Press **Save my current setup**, read what the new profile will hold, and press **Turn on**. Nothing is written before that.
3. On **Home**, press **New** to make another profile or to add skills from a link or folder. Each profile has its own switch.

**Undo** shows for 6 seconds after a switch. To put your agents' settings back later, press **Restore** in the sidebar. It lists what it will change before it changes anything.

<img src="docs/media/screenshot-profiles.png" alt="Home with the Daily profile turned on" width="760">

### In a terminal

To get the `packdeck` command, open **Settings → Advanced → Command line** in the app and press **Install command**. The command and the app share one library.

```text
packdeck scan                            # list the skills your agents already have
packdeck add <github-link-or-folder>     # add a pack of skills and print its id
packdeck profile create daily            # make a profile
packdeck profile add daily --pack <id>   # put the pack in it
packdeck on daily                        # switch the profile on
packdeck restore --dry-run               # list what restore would do, and change nothing
packdeck restore                         # put your agents' settings back
```

## Good to know

- **Agents:** Claude Code, Codex and the Grok Build terminal take whole profiles. The Grok Build desktop app, formerly Cursor, gets them through Claude Code. In Antigravity, Pi, GitHub Copilot CLI, Kimi Code CLI and OpenCode you switch skills one by one. [What works in each agent](docs/agents.md)
- **Your files:** Packdeck does not edit the skill files you already have. It changes only its own entries in your agents' settings, or moves a skill's folder aside when an agent has no setting for it. [How a skill is switched](docs/switching.md)
- **Your yes:** a hook or tool server from a pack runs only after you have read it and allowed that exact version. [Plugin parts](docs/plugin-parts.md)

## Learn more

| I want to | Page |
| --- | --- |
| See and switch everything my agents have | [The Library](docs/library.md) |
| Make, share and bind profiles | [Home and your profiles](docs/profiles.md) |
| Add, update or import skills | [Packs](docs/packs.md) |
| Have AI write or improve a skill | [Create](docs/create.md) |
| Find problems in my setup | [Doctor](docs/commands.md#checking-your-setup-with-doctor) and [blind spots](docs/commands.md#finding-skills-an-agent-does-not-see) |
| Look up a command | [Commands](docs/commands.md) |
| Undo what Packdeck did | [Restoring your settings](docs/restore.md) |
| Work on Packdeck itself | [Working on Packdeck](docs/development.md) |

[All pages](docs/README.md) lists the rest, and [VISION.md](VISION.md) says what Packdeck is for.

## Windows code signing policy

Windows release signing is planned through SignPath Foundation after the project is accepted. Local and pull request builds remain unsigned. Release signing requires a protected release tag, a GitHub environment approval and a separate SignPath approval. Maintainers review changes and approve signing requests for releases built from this repository. The Windows release workflow signs only explicitly allowlisted Packdeck binaries, not third-party libraries. Signing does not guarantee a SmartScreen or Smart App Control verdict.

Team roles: committers and reviewers, @albertc71; approvers, @albertc71.

Privacy policy: This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org).

## License

[MIT](LICENSE)
