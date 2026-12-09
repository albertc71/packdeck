# AI routes and Send in detail

The README's [AI routes and Send](../README.md#ai-routes-and-send) section gives the steps and the routes. This page holds the limits of a Send, how accounts are connected and kept, and how the Claude Code and Antigravity routes run their programs.

## Limits of a Send

Each reply is limited to the size its paste step takes, and Packdeck stops reading a longer one as it arrives:

| Reply | Limit |
| --- | --- |
| Mix | 64 KB |
| Build or fix | 1 MB |
| Review | 256 KB |

- A Send is limited to ten minutes.
- Provider errors are shown by their error code, such as `invalid_grant`, never by the provider's own words, which could repeat a token.
- Ctrl+C, or `packdeck cancel <draft-id>` from another command, stops a running Send and applies nothing.

## What a Send records

Each Send that is applied is recorded on the draft under `sends`, in the same write as the reply:

- the route;
- the model that answered;
- the Send prompt's id, version and sha256;
- the request prompt's id and version;
- the sha256 of the request and of the reply;
- the token usage the provider reported.

A pasted reply adds no record.

## Connecting accounts

### Codex

`packdeck account connect codex` signs in to ChatGPT the way the Codex program does:

1. It prints a link to `auth.openai.com`.
2. The browser returns to `http://localhost:1455/auth/callback`, where Packdeck listens.

If that port is taken, often by the Codex program itself, Packdeck says so. Sign in, then paste the address the browser shows into the waiting command; if the command's input ends first, it stops.

An address from another sign-in is refused, and so is a sign-in that names no ChatGPT plan account.

### Grok Build

`packdeck account connect grok` signs in to xAI with a device code: it prints an `https` link and a short code to enter there, then waits for your approval.

### Antigravity

`packdeck account connect antigravity` first asks the installed Antigravity program whether it is signed in, by opening and closing a session with no prompt.

If it is not, it runs the program's own sign-in, `agy acp --login`, in your terminal: the program prints Google's sign-in link and asks for the code Google's page shows.

The program keeps that sign-in for your whole user account, so a sign-in in Antigravity itself also counts. Packdeck never reads, copies or stores it, and `account list` and `account disconnect` do not show or remove it.

### Listing and removing accounts

- `packdeck account list` shows each connected account's email and expiry, never a token.
- `packdeck account disconnect <id>` removes it, after any refresh already running for that account finishes.

### Refreshing a sign-in

Packdeck refreshes a sign-in shortly before it expires, one process at a time per account, and writes the new tokens back whole. A refresh the provider refuses leaves the account as it was and asks you to connect again.

## Where accounts are kept

Accounts are kept in a folder only your user can read, outside the Packdeck library:

| System | Folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\Packdeck\accounts` |
| macOS | `~/Library/Application Support/Packdeck/accounts` |
| Linux | `$XDG_STATE_HOME/packdeck/accounts`, or `~/.local/state/packdeck/accounts` when it is unset |

`PACKDECK_ACCOUNTS_HOME` chooses another folder. Packdeck refuses:

- a folder inside the library, or one that holds it, also when reached through a link;
- an accounts folder that is itself a link.

Access:

- Packdeck makes a new accounts folder private when it creates it.
- It refuses to read or save accounts in a folder or file another user may open, including through a macOS access entry, or, on Windows, in a folder or file another account owns.
- It checks the folder and any saved account files before a sign-in starts, and checks the new account file again before writing to it. So on Windows a sign-in can still be refused at that last step in a folder that does not pass its access on to new files.
- It does not change the access of a folder it finds.

## The Antigravity route

Antigravity's route is ready when Packdeck finds `agy`:

- in `%LOCALAPPDATA%\agy\bin` on Windows;
- in `~/.local/bin`, `/opt/homebrew/bin` or `/usr/local/bin` on macOS and Linux;
- or on the search path.

Send needs `agy` 1.5.20 or later.

Each Send starts `agy acp` once, with these limits:

- It runs in a folder Packdeck owns, `antigravity` inside the accounts folder, never your own `~/.gemini`, with the program's default customizations off. Your own Antigravity rules, skills, hooks and tool servers do not load.
- A custom agent in that folder, `packdeck-send`, has the Send prompt as its whole system prompt and leaves out the program's own tools.
- The working folder is a new empty folder, removed afterwards.
- Packdeck offers no tool servers and no file or terminal access. It refuses every permission question and stops the Send, applying nothing, at the first tool the program reports using. These are Packdeck's refusals: what the program does on its own before it reports a tool is up to the program, and the custom agent is what keeps its own tools out.
- Packdeck opens one session, sends one prompt, collects the reply and stops the program.

Also:

- The program keeps its own copy of each Send's conversation in that folder.
- `--model` picks another model the program offers on your sign-in; by default the program's own choice answers.
- Packdeck removes `GEMINI_API_KEY`, `GOOGLE_API_KEY` and the Google Cloud variables from the program's environment, so a Send is never billed to an API key.

### What Antigravity takes

Antigravity takes only requests that carry no downloaded files: building a skill or a plugin, fixing the findings of an AI-built draft, and mixing profiles.

A security or compatibility review of a build or an import, or a fix of an imported draft, is refused before the program starts, because the program's own tools could be loaded if it failed to load Packdeck's agent. Send those through Codex, Grok Build or Claude Code, or copy them into your own AI app.

## The Claude Code route

For Claude Code, Packdeck runs the `claude` program on your computer once per Send, on that program's own sign-in, in its default home or the one `CLAUDE_CONFIG_DIR` (or `PACKDECK_CLAUDE_HOME`) names. Packdeck never reads, copies or stores a Claude credential and has no Claude sign-in of its own.

### The command

It runs this with the request on standard input, in a new empty folder it removes afterwards, with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`:

```text
claude -p --output-format json --tools "" --setting-sources "" --strict-mcp-config --no-session-persistence --model <model> --system-prompt <Send prompt>
```

So the model has no tools; your Claude Code settings, hooks, tool servers, `CLAUDE.md` files and Packdeck's profile plugins do not load; and no session is saved.

### Variables Packdeck removes

- every `ANTHROPIC_*` and `AWS_*` variable;
- the `CLAUDE_CODE_USE_*` cloud-provider switches and OAuth token variables;
- `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS`;
- the variables of a Claude Code session it runs inside.

So a Send never answers on an API key, a cloud provider or another home's sign-in, and is not cut short by your own output cap.

### When the route is ready

The route is ready only when both hold:

1. `claude --help` lists every flag a Send passes, such as `--tools`.
2. `claude --setting-sources "" --strict-mcp-config auth status --json` ends without error and reports a Claude plan sign-in with Anthropic named as the provider.

Asked that way, the sign-in check does not load your settings either, so an API key helper or cloud provider set there cannot make it answer for a sign-in the Send would not use.

- Packdeck asks both in an empty folder of its own, again when each Send starts.
- Cancel, or Ctrl+C on `packdeck routes`, stops that check too.
- Otherwise `packdeck routes` says what to do, such as updating Claude Code or opening it and signing in there with `/login`.
- On Windows, Packdeck starts `claude.exe` from the search path; a `claude.cmd` from an npm install is not found.

### How a run is held and stopped

Each `claude` run is held together with what it starts, in a job object on Windows and in its own process group on macOS and Linux, the same way as Packdeck's agent commands.

- A Windows job holds every program `claude` starts; on macOS and Linux a program that leaves the process group on purpose is outside it.
- When `claude` exits, Packdeck ends whatever it left running in the job or group.
- Ctrl+C, `packdeck cancel <draft-id>` or the Send's time limit ends `claude` and everything in its job or group.
- A run finishes only once the job or group is empty and its output has closed. If Packdeck cannot confirm both, for example because a program outside the group still holds the output open, the run fails with an error saying so, nothing is applied, and the desktop app shows that error before it quits.
- On Windows each run starts Windows PowerShell to hold the job, which adds a second or two.
