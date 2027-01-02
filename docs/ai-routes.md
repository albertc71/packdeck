# AI routes and Send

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

## Sending a request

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

A Send is limited to ten minutes, and each reply to the size its paste step takes. Press Ctrl+C, or run `packdeck cancel <draft-id>` from another command, to stop a running Send. It then applies nothing. [Limits of a Send](#limits-of-a-send) gives the limits, and [What a Send records](#what-a-send-records) what each applied Send records.

## Routes

`packdeck routes` lists each agent's route and whether it is ready:

| Agent | Route | Default model |
| --- | --- | --- |
| Codex | Your ChatGPT plan, through `chatgpt.com/backend-api/codex/responses` | `gpt-6.1-terra` |
| Grok Build | Your SuperGrok or X plan, through `api.x.ai/v1/responses` | `grok-4.7` |
| Claude Code | Your Claude plan, through the Claude Code program you installed and its own sign-in | `sonnet` |
| Antigravity | Your Google plan, through the `agy` you installed and its own sign-in | Your `agy` setting |

Use `--model` to ask for another model on the same route.

The Codex and Grok Build routes are off until you connect an account with Packdeck's own sign-in. The Claude Code route uses the sign-in of the program you installed. The Antigravity route is ready when `agy` is found. Sign in by running `agy` yourself, since Packdeck never reads that sign-in. [The Antigravity route](#the-antigravity-route) explains what a Send does and what Google's terms ask.

There is no paid fallback. Packdeck never reads the Codex or Grok programs' logins, `~/.pi`, or API-key variables such as `OPENAI_API_KEY` or `XAI_API_KEY`.

## Accounts

| Command | What it does |
| --- | --- |
| `packdeck account connect codex` | Signs in to ChatGPT the way the Codex program does, through the browser |
| `packdeck account connect grok` | Signs in to xAI with a device code |
| `packdeck account list` | Shows each connected account's email and expiry, never a token |
| `packdeck account disconnect <id>` | Removes a connected account |

A local code plugin can also [pick the backend and model](#code-routes) for a Send, and another can [read a link](importing-skills.md#link-source-parsers) for an import. Each shows what it chose before anything is sent or fetched.

The sections below cover each sign-in, where accounts are kept, and exactly how the Claude Code and Antigravity programs are run.

## Limits of a Send

[Sending a request](#sending-a-request) gives the ten-minute limit and how to stop a Send. Each reply is limited to the size its paste step takes, and Packdeck stops reading a longer one as it arrives:

| Reply | Limit |
| --- | --- |
| Mix | 64 KB |
| Ask or Ask Packdeck | 64 KB |
| Build or fix | 1 MB |
| Review | 256 KB |

- Provider errors are shown by their error code, such as `invalid_grant`, never by the provider's own words, which could repeat a token.

## Code routes

A [local code plugin](plugins.md#local-code-plugins) of the route kind picks the backend and model for one Send from the choices its manifest declares, knowing only whether the request builds, fixes, reviews or mixes. In the desktop app, choose it from the Send menu; the choice is shown with the plugin's version, backend, model and request before **Send**. In the command line, `packdeck request <draft-id> --route code:<name>` (with the request's own options) shows the choice. For a build, fix or review request it prints the prompt, then the command that sends it: `packdeck send <draft-id> --route code:<name> --request <sha256> --destination <value>`, again with the same options. For a mix request, and with `--json`, it prints JSON holding the request and, under `route`, the choice; send with the same command, taking `--request` from `sha256` and `--destination` from `route.destination`.

The destination value binds the draft, the request, the plugin installation and approval, and the chosen backend and model, so a change to any of them refuses the Send and you read the choice again. The call is the same single, tool-free call a Send with `--agent` makes on that backend, under the same limits and checks, with no other backend tried if it fails. A reply that names another model than the chosen one is refused and applies nothing; a dated release of the chosen model, or for a family name such as `sonnet` a version of that family, counts as the chosen one. The backend's own switch in Plugins still applies. Antigravity and Grok Build are never offered to a route. A request that asks for changes to a built draft, and the questions of **Ask** and the organizer, take no code route.

## What a Send records

Each Send that is applied is recorded on the draft under `sends`, in the same write as the reply:

- the route;
- the model that answered;
- the Send prompt's id, version and sha256 (`send-agent` for Antigravity);
- the request prompt's id and version;
- the sha256 of the request and of the reply;
- the token usage the provider reported.

A pasted reply adds no record.

## Watching a reply as it is written

In the desktop app, a Send shows the reply as the route writes it, as plain text, and the AI's thinking when the route sends it (Claude Code and Antigravity do). Settings, Create, Live reply chooses where: under its request in the thread (the default), or in a Live tab in the sidebar. This is for watching only: the reply that is checked, kept and applied is the one the route returns when it finishes, and nothing leaves your computer that did not before. A Send that is cancelled or stops before the route finished its reply keeps the text written so far on its thread, marked as a partial reply never checked. A complete reply that fails the checks is kept as refused, with the reason, as before. The `packdeck send` command prints no live text.

## Connecting accounts

### Codex

`packdeck account connect codex` signs in to ChatGPT the way the Codex program does:

1. It prints a link to `auth.openai.com`.
2. The browser returns to `http://localhost:1455/auth/callback`, where Packdeck listens.

If that port is taken, often by the Codex program itself, Packdeck says so. Sign in, then paste the address the browser shows into the waiting command; if the command's input ends first, it stops.

An address from another sign-in is refused, and so is a sign-in that names no ChatGPT plan account.

### Grok Build

`packdeck account connect grok` signs in to xAI with a device code: it prints an `https` link and a short code to enter there, then waits for your approval.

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
- On Windows it reads owners and access lists with Windows PowerShell, also where an organisation limits it. Each Packdeck process keeps one running for most of these checks, from its first check until 10 seconds after its last or until that process ends. Each check still reads the folder and files as they stand at that moment.

## The Antigravity route

For Antigravity, Packdeck runs the `agy` program on your computer once for each press of Send, as `agy acp`, which speaks the [Agent Client Protocol](https://antigravity.google/docs/ide/extensions/acp/). Packdeck adds no flag, so `agy` runs as its own agent, with its own instructions, tools, settings and Google sign-in. Packdeck never reads, copies or stores an Antigravity credential and has no Antigravity sign-in of its own. If `agy` is not signed in, the Send says so: run `agy` in a terminal, sign in there, then Send again. Packdeck looks for `agy` in its usual install folders, then on your search path.

Google's [Antigravity terms](https://antigravity.google/terms/), as read on 15 December 2026, permit using the unmodified program through a third-party interface over this protocol. They prohibit using its sign-in outside `agy`, modifying it, using it as a bare model service and sharing its plan, and name suspension of Antigravity access as the consequence. Google decides how they apply.

### One Send

- One press starts `agy` once and sends at most one prompt. Packdeck does not retry, loop or change account.
- The prompt is the request you read, then a short text (prompt `send-agent`, which you can edit in Plugins) asking `agy` to write a build's files into its working folder.
- The working folder is new and empty, and Packdeck removes it afterwards. For a build or fix, the files `agy` wrote there are the reply; otherwise its last answer is.
- When `agy` asks for a permission, the panel or the terminal shows what it asks to do with `agy`'s own choices, and `agy` gets the one you press. Packdeck never answers by itself. A permission `agy` does not ask for, because your own `agy` settings already allow it, shows no question.
- `agy` runs with your own settings, so it can use the tools, tool servers and skills you gave it. It is not confined to the scratch folder.
- API key and Google Cloud project variables are not passed to it.
- `--model` asks `agy` for that model, and the Send stops if `agy` does not offer it or answers with another.
- Cancel, the ten-minute limit and cancelling the draft stop `agy` and the programs it started.

Because `agy` has tools, Antigravity takes only build, fix and mix requests of drafts an AI built. Reviews, imported drafts, copies of skills, Revise, Ask and the organizer never reach it.

Packdeck does not run `agy` for plugin operations; installed copies and hooks can remain active and are reported when found.

## The Claude Code route

For Claude Code, Packdeck runs the `claude` program on your computer once per Send, on that program's own sign-in, in its default home or the one `CLAUDE_CONFIG_DIR` (or `PACKDECK_CLAUDE_HOME`) names. Packdeck never reads, copies or stores a Claude credential and has no Claude sign-in of its own.

### The command

It runs this with the request on standard input, in a new empty folder it removes afterwards, with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`:

```text
claude -p --output-format stream-json --verbose --include-partial-messages --tools "" --setting-sources "" --strict-mcp-config --no-session-persistence --model <model> --system-prompt <Send prompt>
```

So the model has no tools; your Claude Code settings, hooks, tool servers, `CLAUDE.md` files and Packdeck's profile plugins do not load; and no session is saved. The stream-json output lets the desktop app show the reply as it is written; only the final result line is the reply that is checked.

### Variables Packdeck removes

- every `ANTHROPIC_*` and `AWS_*` variable;
- the `CLAUDE_CODE_USE_*` cloud-provider switches and OAuth token variables;
- `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS`;
- the variables of a Claude Code session it runs inside.

So a Send never answers on an API key, a cloud provider or another home's sign-in, and is not cut short by your own output cap.

### When the route is ready

The route is ready only when both hold:

1. `claude --help` lists every flag a Send passes, such as `--tools` and `--include-partial-messages`.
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
- On Windows each run starts a launcher to hold the job: Node.js 26.1 or newer, or Windows PowerShell, which adds a second or two. [Windows PCs that limit PowerShell](agent-commands.md#windows-pcs-that-limit-powershell) says which.
