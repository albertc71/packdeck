# Plugins

Packdeck keeps one list of what it is made of. Each entry is a plugin with an id (`kind:name`), a kind, where it came from, whether it is on, its settings and whether it is locked. Parts of Packdeck are changed by applying a set of operations to this list, never by editing a file by hand.

## The list

`packdeck plugins` prints it; the desktop app shows it in Plugins. The list is stored in `plugins.json` in the Packdeck home and holds only what differs from the built-in list, so a home that never changed a plugin has no such file.

| Kind | Ids | What off does |
| --- | --- | --- |
| `core` | `core:library`, `core:journal`, `core:blockers`, `core:consent` | Locked: always on. The library and write lock, the settings journal and Restore, the blocking checks, and your yes and Save. |
| `view` | `view:profiles`, `view:skills`, `view:studio`, `view:settings`, `view:plugins` | The desktop app hides the view from its sidebar. The command palette still reaches Plugins, so the view can be switched on again. |
| `agent` | `agent:claude`, `agent:codex`, `agent:antigravity`, `agent:grok`, `agent:cursor`, `agent:pi` | A build request no longer names that agent, a request that names it is refused, and the desktop sidebar hides it. Switching skills for the agent is unchanged. |
| `link-source` | `github`, `git`, `archive`, `skill-file`, `skills-sh`, `well-known`, `marketplace`, `folder` | Packdeck refuses links of that kind, with the plugin's id in the message. |
| `warning` | the 11 warnings in [built-in checks](built-in-checks.md) | A muted warning is left out of the draft's shown report and its count. `warning:hook` and `warning:tool-server` are locked, since they belong to the typed yes. |
| `route` | `route:codex`, `route:grok`, `route:claude-code`, `route:antigravity` | The route's Send is off; copy and paste still works. |
| `prompt` | the built-in request prompts | Your copy of a prompt is a new version of it. Packdeck refuses a copy that changes the `{{placeholders}}` or drops the sentence that tells the AI to treat the data as data. |
| `pack`, `profile` | read from the library | Added, removed and, for profiles, switched and given members through a set. |

Nothing locked can be switched off, removed or changed: editing `plugins.json` by hand to unlock a record has no effect.

## Change sets

A change set is a JSON file:

```json
{
  "title": "Quiet",
  "operations": [
    { "op": "switch", "id": "link-source:archive", "enabled": false },
    { "op": "set", "id": "prompt:build-skill", "key": "text", "value": "…your copy…" },
    { "op": "add", "id": "profile:Daily" },
    { "op": "add-member", "profile": "profile:Daily", "pack": "pack:matt", "skill": "tdd" }
  ]
}
```

Operations are `add` (a profile, or a pack from a ready draft with `draft`), `remove`, `switch`, `set` (a prompt's `text`, or `null` to drop your copy), `add-member` and `remove-member`. A set holds at most 200 operations, and an unknown field is refused.

Packdeck checks the whole set before it writes anything:

- every name exists, or is added earlier in the same set;
- nothing locked is touched;
- a removal lists what depends on it, and puts quarantined skills back first;
- a pack from a link goes through the import draft and its checks, and is added only from a draft that is ready;
- one refusal refuses the whole set, with the number of the operation, and no file changes.

A checked set then applies in one write-locked step. If a step fails part way, the steps before it are taken back before the error is shown.

## History and Undo

History keeps the last 20 sets (`plugin-history.json`). `packdeck plugins undo` and the Undo button revert the newest set only. Undo restores the plugin list, the profiles and the approvals file to the bytes they had before the set, and refuses if one of those files was edited since, so it never overwrites a later change.

Some sets cannot be taken back:

- removing a pack whose quarantined skills were put back, which History marks as not undoable;
- a set whose Undo would overwrite a file changed since.

A set that switches a profile or changes the members of a profile that is on goes through the settings journal, as `packdeck on` does. Undo reverses it there, but the backups the journal kept stay; only `packdeck restore` removes them. The change card and History say so.

## Commands

```
packdeck plugins [list] [--kind <kind>]
packdeck plugins on <id>
packdeck plugins off <id>
packdeck plugins check <file>
packdeck plugins apply <file>
packdeck plugins history
packdeck plugins undo
```

`on` and `off` apply a set of one switch. `check` prints the checked set and exits with 1 when it is refused. Change set files over 512 KB are refused.

## What this does not change

Restore, the blocking checks, the typed yes for hooks and tool servers, the Save rule for drafts and the import safeguards work as before, and none of them can be switched off here.
