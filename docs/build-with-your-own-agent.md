# Build with your own agent

Packdeck comes with a built-in pack, `builtin:packdeck-tools`. It has two skills for your own Claude Code or Codex, on your own AI subscription:

- `packdeck-build` builds a skill or plugin as a Packdeck build draft.
- `packdeck-change` turns what you ask for into a change set and stages it for you to apply in the desktop app, as [Change Packdeck from your agent](#change-packdeck-from-your-agent) describes.

The text of the pack is part of Packdeck's own code, so adding it uses no network and no package manager. In the desktop app, you can install or update it in one click from **Settings → Advanced → Command line → Agent tools pack** (adding it to your library without changing agent settings), or from the terminal:

```text
packdeck add builtin:packdeck-tools
packdeck profile create "Agent tools"
packdeck profile add "Agent tools" --pack builtin:packdeck-tools
packdeck on "Agent tools"
```

The pack is then on like any other profile's, and Claude Code and Codex load both skills once they reload. The Grok Build terminal gets them through a switched-on profile that holds them, like Claude Code does. Packdeck does not deliver them to Antigravity.

Adding the pack again leaves an up-to-date copy alone and replaces one that an older Packdeck added. Turn its profile off and on to load the new text.

## What the agent does

Ask your agent for a skill or plugin and it follows `packdeck-build`:

1. It runs `packdeck stage build`.
2. It reads the built-in build prompt with `packdeck request`.
3. It writes the files into a folder.
4. It runs `packdeck validate <draft-id> --folder <folder>` and `packdeck check`.
5. It fixes the findings and tells you the draft is ready for you to review.

`packdeck-build` covers building only. The only Packdeck commands it runs are `stage build`, `request`, `validate`, `check` and `inspect`, and it tells the agent never to run any other. So it never adds, stages, confirms, sends or cancels anything else, switches profiles or packs, or reviews skills from a link or a download. It also tells the agent never to install software.

To review downloaded files, copy the review request into an AI chat yourself, or use a connection with tools off, as [Review requests](review-requests.md) and [AI routes and Send](ai-routes.md) describe.

## `validate --folder`

`validate --folder` reads every plain file under the folder as the reply's files. The limits and rules are the same as for a JSON reply: at most 40 UTF-8 text files, 128 KB each and 512 KB in total.

- A folder is refused if it is a link, or if it holds a link, a junction or any entry that is not a plain file or folder. No file is read through a link.
- A skill folder holds one folder, named for the skill, whose `SKILL.md` front matter gives the description.
- A plugin's name and description come from its `.claude-plugin/plugin.json`, or from `plugin.json` at its top. Without either, they come from its `.codex-plugin/plugin.json`, `.cursor-plugin/plugin.json` or `.grok-plugin/plugin.json`, in that order.
- A refusal names a file as `files[N]`. N is its place among the folder's files sorted by path as text, counting from zero.

## Saving an agent-made draft

Every build draft staged or validated through the `packdeck` command is marked agent-made, and the mark stays. That includes a build or fix reply taken by `packdeck send`. Packdeck cannot tell an agent from you there, because some agents run commands in a terminal, as your editor's agent may.

A person can save an agent-made draft in one of two ways:

| Way | When it works |
| --- | --- |
| Save in the desktop app | Always; it counts as the person's confirmation |
| `packdeck confirm <draft-id>` in an interactive terminal | Only when the desktop app's Settings switch `Save agent drafts from your terminal` is on (`agentDraftSave: "typed-name"` in `settings.json`) |

`packdeck confirm` shows the draft's name, description and number of findings and asks you to type its name. A wrong name, or input that ends, saves nothing. Your yes holds for the files you were shown, so if the agent validates other files in the meantime, nothing is saved.

The switch is off at first, and only the desktop app can change it. No `packdeck` command does, because your agent could run that command too. While it is off, `packdeck confirm` refuses an agent-made draft without asking and says to save it in the app. From a shell without a terminal it refuses either way. A refusal leaves the draft as it was.

A saved agent-made pack records `agentMade` under `builtWithAi`.

If you call the engine from code, pass `{ person: true }` to confirm an agent-made draft, and optionally the preview `hash` the person saw. A caller that asked for a typed name also passes `via: "typed-name"`, which counts only while the switch is on.

The mark keeps an agent from saving its own draft as one of its ordinary steps. It is not a sandbox. Any program that runs as you, including an agent, can change your files, Packdeck's `settings.json` among them. With the switch on, an agent that runs commands inside a terminal could type the name.

## Change Packdeck from your agent

Ask your agent to switch something on or off, or to put a skill in a profile or take it out, and it follows `packdeck-change`:

1. It reads the list with `packdeck plugins list --json` and the library with `packdeck list --json`.
2. It writes a [change set](plugins.md#change-sets) file with only what you asked for.
3. It runs `packdeck plugins stage <file>`. If Packdeck refuses the set, it fixes the file and stages it again.
4. It tells you the set's steps and that nothing has changed yet.

Staging checks the set as Apply would, and keeps it on the change card in the desktop app's Plugins view, marked as made by your coding agent. While any such set waits, **Needs you** on Home shows one row for them, and its **Review** opens the change card. A set that touches the locked core is not kept, and neither is one the check refuses for any other reason. Nothing else changes until you press Apply on its card. Discard drops the set. Undo on its card takes back the applied set while it is the newest in History. A set nobody applies is dropped after a day.

Only the desktop app's Apply applies a staged set. No `packdeck` command does, because your agent could run that command too. Apply applies the set as its card shows it. If the check reads differently by then, or Apply stops and puts everything back, nothing changes and the card offers the set again with a new check.

`packdeck-change` runs only `plugins list`, `list`, `plugins check` and `plugins stage`. It tells the agent never to apply, switch, undo, restore, add or remove anything itself.

Like the agent-made mark on build drafts, this keeps your agent from applying its own change as one of its ordinary steps. It is not a sandbox. A program that runs as you can still run `packdeck plugins apply` or change Packdeck's files.
