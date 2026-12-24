# Plugins

Packdeck keeps one list of what it is made of: views, agents, link sources, warnings, AI routes, prompts, packs and profiles, and a locked core that cannot be switched off. `packdeck plugins` prints the list, and the desktop app's Plugins view shows it with a change card and History. Each entry is a plugin with an id (`kind:name`), a kind, where it came from, whether it is on, its settings and whether it is locked. Parts of Packdeck are changed by applying a set of operations to this list, never by editing a file by hand. A change is a set of operations that Packdeck checks as a whole and applies in one step. You can undo it with `packdeck plugins undo`.

To add a harness Packdeck does not know, [review an Agent manifest](#adding-an-agent). The preview lists its folders and the skills found there. Choose a logo or keep the letter tile, then press Apply.

## Local code plugins

A local code plugin is a small WebAssembly module of one of four kinds: a **view** over your library, a **switch** that [turns one skill on or off in an Agent's settings file](#settings-switches), an **AI route** that picks the backend and model for a Send, or a **link source parser** that turns a link into a source to import. Only the Linux x64 desktop and command line with the [verified worker](plugin-worker.md) can run them, and switches run in the desktop only. The OS must support the worker's Landlock and seccomp policies. Unsupported platforms and missing or rejected workers have no fallback. An ordinary skill pack never runs as code. The module itself performs no call, download or write: Packdeck checks its answer and does the one thing shown, under your approval.

1. In **Plugins → Local code plugins**, enter the absolute path of a plain local folder and press **Add plugin**. This copies a snapshot, off. The source folder is not watched or used again. There is no installer, script, marketplace, automatic update or sync.
2. Press **Review**. Check the source, version, ID, library, what it may do and the full SHA-256. The digest identifies bytes, not an author. Type `yes` from the keyboard and press **Apply** once. A paste, flag, agent, hook or change set cannot do this. Approval does not run the plugin or approve a hook, server, Send, draft or settings edit.
3. Use it: **Open view** for a view, **Choose skill** for a switch, **Choose with** its ID in a request's Send menu for a route, or **Read the link with** its ID when reviewing a link for a parser. A view runs once when opened. Only Packdeck draws the groups and skill names. **Inspect skill** checks the current installation, permission, profile membership and inspector switch again. A changed result must be opened again.
4. **Off** cancels current use but keeps approval for the same installation. **Resume** allows another explicit use. **Revoke** takes permission back immediately. **Remove** revokes before deleting the copy. Remove and add again to replace a package, even at the same version. Restoring **All agents** withdraws every code permission before recovery. None of these actions creates an undoable permission. If a stop or withdrawal is unconfirmed, repair storage and restore **All agents** before using code.

Switching a plugin off and on again, revoking it, replacing it or restoring **All agents** ends every choice it made before: the next Send or fetch is shown and confirmed again. The CLI uses the same library. `packdeck plugins list --kind view` includes local views and switches, and `--kind route` and `--kind link-source` include local routes and parsers. Use `packdeck plugins inspect code:profile-groups` to see the binding, `packdeck plugins off code:profile-groups` to pause, `packdeck plugins on code:profile-groups` to resume an approved copy, or `packdeck plugins deny code:profile-groups` to revoke even with broken History. No CLI grant exists, and a switch can only be proposed and applied in the desktop.

### Package contract

Use exactly two plain files with no links: `manifest.json` (at most 4096 bytes) and the module, named `view.wasm`, `harness.wasm`, `route.wasm` or `source.wasm` after its `point` (at most 5 MiB, [worker ABI](plugin-worker.md#binary-contract-v1)). Write the manifest as compact UTF-8 JSON in exactly this field order with no trailing newline:

```json
{"schema":1,"id":"code:profile-groups","version":"1.0.0","point":"view","permissions":["skills:status"],"destination":"library"}
```

| Kind | `point` | `permissions` | `destination` |
| --- | --- | --- | --- |
| View | `view` | `["skills:status"]` | `"library"` |
| Switch | `harness` | `["skill:switch"]` | `"agent:<id>"`, followed by a [`template`](#settings-switches) field |
| AI route | `route` | `["request:purpose"]` | one to eight different `{"backend":…,"model":…}` choices |
| Link source parser | `source` | `["link:public"]` | one public host name |

Use a unique lowercase ASCII slug, starting with a letter, with digits and single internal hyphens allowed, up to 48 characters. Built-in names are reserved. Use three decimal version components of up to six digits without leading zeroes. A library holds up to 16 local code plugins. The hash covers `Packdeck package v1` followed by NUL, then each filename and its bytes, in filename order, each prefixed by a four-byte little-endian length. Only the isolated worker validates and executes the module, when it is used.

The module reads one compact JSON object and answers with another.

**View.** Input is like `{"rows":[{"id":"48e230bcbb8ab6914daca2ef62a3b9e5","enabled":true}]}`. The first 256 library skills get fresh opaque IDs for this call. `enabled` means membership in an active profile, not the effective settings of a specific agent. Return the same shape, preserving fields and order within each row. Select or reorder rows, without duplicates. The host groups them by membership. No guest text, custom labels, prompts, HTML, scripts, links, assets, IPC, file paths or arbitrary actions.

**Switch.** See [Settings switches](#settings-switches).

**AI route.** A route may offer only `codex` with a `gpt-` model, or `claude-code` with `opus`, `sonnet`, `haiku`, `fable` or a `claude-` model; no other backend, address, key, command or fallback. Input is `{"purpose":"mix","choices":[…]}`, where `purpose` is `build`, `fix`, `review` or `mix` and `choices` is its own manifest list. It is never given the request's text, a reply, a sign-in or the history. Answer with one of the choices, byte for byte.

**Link source parser.** Input is `{"link":"https://…"}`: a public https link with no query, no part after `#`, no credential, percent-encoded or not, and no private host name. Answer `{"source":"https://<its host>/…"}`, with an optional `"pin"` (a 40-character commit for a Git source, a 64-character SHA-256 for an archive). The source must be a plain link on the declared host that Packdeck already imports, other than a marketplace or a skills.sh page. See [Link source parsers](importing-skills.md#link-source-parsers).

Treat `.code-views` as private local state, not a portable backup. Approvals are separate from `plugins.json`, History, Undo and hook approvals. A missing, damaged, replaced or mismatched installation or permission cannot inherit a built-in default. A changed digest or scope needs a new review. This assumes a trusted desktop, OS and user account; it does not defend against someone controlling the account, its debugger or the entire disk.

## Settings switches

Some harnesses turn a skill on or off in their own settings file instead of by moving its folder. A switch plugin lets Packdeck make that one edit for an [Agent you added](#adding-an-agent). The Agent keeps its folder rules, name and logo, and adding, removing or using it needs no code.

1. Add the plugin as above and press **Review**. The review names the Agent, the settings file, the field and the template. Type `yes` and press **Apply**. This writes nothing to the settings.
2. Press **Choose skill**, then **Turn off** or **Turn on** beside one skill. The code runs once and Packdeck shows the affected lines as they are now and as they would be. Nothing is written yet.
3. Press **Apply** to write them, then make the Agent load the change as the result tells you. **Cancel** writes nothing.

### The target

The package names an Agent and one of four templates. Packdeck derives the file from that Agent's registered folders: all of its own skill folders must sit directly in one folder below your home folder, and the settings file is in that folder. A plugin cannot name a file, a key or a path. Built-in harnesses, Packdeck's home, and folders shared with another Agent are refused.

| Template | File | Recognised form |
| --- | --- | --- |
| `json-disabled-list` | `settings.json` | `"skills": { "disabled": ["name"] }` |
| `json-boolean` | `settings.json` | `"skills": { "name": { "enabled": true } }` |
| `toml-disabled-list` | `config.toml` | `[skills]` with `disabled = ["name"]` |
| `toml-boolean` | `config.toml` | `[skills.name]` with `enabled = true` |

The template must match what the harness really reads. Packdeck checks the shape of the file, not the harness. The list, or the skill's `enabled` key, must already exist: Packdeck never creates a file, a table or a field.

Packdeck refuses a folder that holds both `settings.json` and `config.toml`; a linked, hard-linked or redirected file; a file over 256 KiB or not UTF-8; JSON with comments or a repeated key; and settings that mix the list and boolean forms. A skill whose folder is a link, whose name another of the Agent's skills shares, or whose name is not 1 to 64 letters, digits, dots, hyphens or underscores starting with a letter or digit is listed but cannot be switched. An Agent with more than 256 skills is refused.

### What the code sees

The second file is `harness.wasm` in place of `view.wasm`, with the same limits. The manifest is compact JSON in this order:

```json
{"schema":1,"id":"code:orbit-switches","version":"1.0.0","point":"harness","permissions":["skill:switch"],"destination":"agent:orbit","template":"json-disabled-list"}
```

The input is `{"skill":"…","current":true,"desired":false,"field":"member"}`: an opaque ID for this call, the current and wanted state, and `member` for a list or `boolean` for a key. The only accepted output is the matching change, `{"skill":"…","member":true}` to add the skill to the disabled list (`false` removes it) or `{"skill":"…","value":false}` to set the key, in that order. Anything else is refused and nothing changes. The code gets no skill name, path or file contents.

### Apply, Undo and Restore

Apply rechecks the permission, the Agent, the skill folder and the settings file under the library write lock, and refuses if any of them changed since the preview. It edits only that skill's entry and keeps the rest of the file, including comments and line endings. The yes covers one installation and one target: replacing the package or the settings folder, or changing the Agent's folders, needs a new review. Switching the Agent off refuses new switches.

Each switch is one set in [History](#history-and-undo), and Packdeck records what it wrote in `harness-switches.json` in its home, up to 256 switches. **Undo** puts the file back as it was, and refuses if anything changed it since. **Restore** (`packdeck restore`) works through the recorded switches newest first. It puts an entry back only where it still holds what Packdeck wrote, keeps your later edits, and names anything it could not restore, which stays on record for another try. Neither needs the plugin, its permission or the Agent: you can remove all three first. Neither gives back a withdrawn yes. To restore just one Agent, Packdeck also needs its registered ID and the same settings folder. Use **All agents** for older switches recorded only by display name or for an Agent you removed.

The Library and profiles do not read these settings, so a skill switched off here still shows as installed. A program that writes the settings at the very moment Packdeck replaces the file can lose its edit, so close the harness first. A write that is killed midway can leave a `.tmp` file beside the settings; it is safe to delete.

## The list

`packdeck plugins` prints it; the desktop app shows it in Plugins. The built-in parts are kept in `plugins.json` in the Packdeck home. A home that never changed one has no such file; the first change writes a record for every built-in part. Packs and profiles are read from the library and are not stored there.

| Kind | Ids | What off does |
| --- | --- | --- |
| `core` | `core:library`, `core:journal`, `core:blockers`, `core:consent` | Locked: always on. The library and write lock, the settings journal and Restore, the blocking checks, and your yes and Save. |
| `view` | `view:profiles`, `view:skills`, `view:studio`, `view:settings`, `view:mix-with-ai`, `view:command-palette`, `view:ask-packdeck`, `view:inspector`, `view:plugins` | The desktop app hides it: a view leaves the sidebar, Mix with AI, the command palette and Ask Packdeck lose their buttons and menu rows (and Ctrl+K or Ctrl+J), and with the inspector off a skill does not open. Add link or folder uses its own dialog and stays available when Create is off. `view:plugins` is locked, since it is the way back; open Plugins from **Settings → Advanced** or Ctrl+K (it also appears directly in the sidebar when both Settings and the command palette are off). Restore stays reachable from the sidebar on every screen, the Plugins view, Settings, and the command palette. |
| `agent` | one per writable harness in `packdeck harnesses`, including your own Agents | Off pauses scans and switches for this reader and hides it from the sidebar. Other readers still see shared folders. Off does not reverse past settings changes; Restore remains available. Only Claude Code, Codex, Antigravity and the Grok Build terminal are build targets. Switching an Agent on cannot enable an AI route, sign in or run it. |
| `agent` | `agent:infinitary-crew` | Starts off. Off hides the Infinitary crew badges and warnings in Packdeck. It never changes an agent or Infinitary setting and cannot be removed or given a logo. |
| `link-source` | `github`, `git`, `archive`, `skill-file`, `skills-sh`, `well-known`, `marketplace`, `folder` | Packdeck refuses links of that kind, with the plugin's id in the message. |
| `warning` | the 11 warnings in [built-in checks](built-in-checks.md) | A muted warning is left out of the draft's shown report and its count. `warning:hook` and `warning:tool-server` are locked, since they belong to the typed yes. |
| `route` | `route:codex`, `route:grok`, `route:claude-code`, `route:antigravity` | The route's Send is off; copy and paste still works. |
| `prompt` | the built-in request prompts | Edited, not switched. Your copy of a prompt is a new version of it, used by this Packdeck home only. Packdeck refuses a copy that changes the `{{placeholders}}`, moves one into or out of a `BEGIN DATA` block, drops the sentence that tells the AI to treat the data as data, or holds a password, key or token. |
| `pack`, `profile` | read from the library | Added and removed through a set; profiles are also switched and given members. A pack is switched through a profile that holds it. Its row counts skill files and, for a library pack, switches that apply across harnesses. Use the Library for per-harness status. |

Nothing locked can be switched off, removed or changed: editing `plugins.json` by hand to unlock a record has no effect.

A request that uses your edited Send system prompt shows that text separately. A build, fix or mix request also shows your edited `send-agent` text, which only a Send through Antigravity adds. The Send digest covers every shown text, so a later edit requires making and reading the request again. Copy prompt still copies only the request text.

## Adding an Agent

In Plugins choose **Paste a change set**, paste a proposal like this one and choose **Review set**. Replace the example folders with existing folders in your home. Omit `hooks` or `agents` if you do not use them.

```json
{
  "title": "Add DeepSeek Harness",
  "operations": [{
    "op": "add",
    "id": "agent:deepseek",
    "manifest": {
      "id": "deepseek",
      "name": "DeepSeek Harness",
      "skills": [{ "path": "~/.deepseek/skills", "switch": "quarantine" }],
      "hooks": [{ "path": "~/.deepseek/hooks", "switch": "quarantine" }],
      "agents": [{ "path": "~/.deepseek/agents", "switch": "quarantine" }],
      "reload": "open a fresh session"
    }
  }]
}
```

- The id is new, begins with a lowercase letter and uses up to 48 lowercase letters, digits or hyphens. Built-in ids stay reserved. Removing an Agent does not free its id for reuse in the same set. Folders must be plain directories below your home, outside Packdeck's home. Use `~/` or an absolute path. Links and overlapping roots are refused; an exact existing non-system built-in skills folder may be shared.
- A manifest is data, never a command. It records hook and agent folders without installing or running their contents. It cannot edit settings or install a profile plugin. Skill switches move folders to quarantine; this affects every reader of a shared folder. The reload hint is text only.
- Check the list of folders and skills before **Apply**. If the folders or the list change, review the proposal again. Nothing registers on review alone.
- Packdeck reserves each inventory's library folder even when its Agent is paused or the source folder is missing. If an import and a scan would use the same folder, pick a different name before adding the second one. If their names differ only by case and Review has no existing folder name to compare, it says so. Apply then checks in the library before saving either one.
- A proposal can include `"logo": "https://…"` in `manifest`. Review downloads public HTTPS links only. **Choose logo** selects a local file instead, both in the preview and later on the Agent row. Packdeck accepts PNG, WebP and SVG up to 256 KiB. It rebuilds SVG from static shapes without scripts or outside references. Missing or failed images give a letter tile. Apply saves the checked image under `~/.packdeck/agents/<id>/logo`, not the link. To change one by proposal use `{"op":"set","id":"agent:deepseek","key":"logo","value":"https://…"}` in `operations`, or `null` for a letter tile.
- **Remove** stages removal. Apply returns the Agent's quarantined skills before dropping its scans. It leaves the harness and its original files in place. A blocked destination or a profile that would lose its source stops the set. Undo on the newest set brings back the registration, logo, inventory and previous quarantine. Switching an Agent off instead keeps its registration.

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

Operations are `add` (an Agent with a `manifest`, a profile, or a pack from a ready draft with `draft`), `remove`, `switch`, `set` (an Agent’s `logo`, a prompt’s `text`, or `null` to drop your copy), `add-member` and `remove-member`. For `agent:infinitary-crew`, `set` takes the key `source` with value `your-word` (Packdeck switch) or `ask-infinitary` (Ask Infinitary). A set holds at most 200 operations, and an unknown field is refused.

Review is read-only. Packdeck checks the whole set before saving any of its changes:

- every name exists, or is added earlier in the same set;
- nothing locked is touched;
- a removal lists what depends on it and where quarantined skills will go back. A changed saved copy or an occupied destination refuses the set (except when an outer skill goes back around inner skills of its own that were already switched back on);
- a pack with a standing yes for hooks or tool servers is not removed until you take the yes back (`packdeck parts deny <part-id>`). The Settings switch `Take back a yes before removing a pack` (`packdeck setting withdraw-before-removal on|off`) is on by default; off, Apply takes the yes back as it removes the pack, and the change card and History say Undo will not give it again;
- a pack from a link goes through the import draft and its checks, and is added only from a draft that is ready;
- a profile change checks the settings paths, existing Codex plugin ownership, and whether an earlier agent command may still be running. It runs the applicable settings editors without saving their changes;
- one refusal stops the whole set. Packdeck gives the operation number and saves none of the proposed changes.

Apply and Undo check folder names under the library write lock. If two names differ only by case and no existing folder name can settle the question, Packdeck briefly creates and removes a temporary folder inside the library. It does this before deciding whether to proceed, even if it ultimately refuses. The check saves no pack, setting or History change.

Under the same lock, Packdeck records each change in the set before making it, so it can roll back a failed or interrupted set. The next locked write finishes interrupted recovery or backup deletion before changing anything else. Restore and taking back a yes are the exception: they run even when finishing an interrupted write fails, keep its recovery copies and the conflicting file, and name the trouble beside their result. A yes taken back this way stays taken back when recovery finishes later. The window's list of the agents' own skills also goes on while `approvals.json` is damaged: the window names that file, and recovery waits until it reads again. Recovery checks its recovery copy and the yes record before writing and leaves both as they are when it cannot verify them. When a yes was taken back meanwhile, even by a set that never wrote the yes record, recovery does not put a generated plugin or a Grok Build terminal folder back on the path an agent loads; it keeps the record until it has rebuilt them from the yeses that stand and only then makes them reachable, so none ever holds a withdrawn part. A saved generated folder goes back without the plugins Packdeck published, which are then rebuilt; a plugin it did not publish, and any file someone changed in the saved folder, stay as they are, a saved plugin leaves the copy only while it is the same folder with the same contents Packdeck recorded, and a live folder that holds anything the set did not write is moved beside the generated folder as `.plugin-kept-` followed by a code, which the notice names, and a saved folder that no longer matches what the set saved is kept with the record. The plugins taken out of the saved copy are moved, one rename each, into a folder made for them beside the copy, and removed from there only while each is still the folder that was recorded; anything else in that folder stays. A saved Packdeck plugin that someone edited, and that holds hooks or tool servers, a file under its parts folder, anything Packdeck cannot read, or lists a part without a standing yes, is not put back (a plugin that holds only an inert manifest, even one routing to plain command or skill files, with every part it lists still approved, goes back as it was), whether or not it has a parts list, since a list names the yeses a plugin was made from and does not show its content is still that, and a yes recorded as taken back counts as gone even when the yes record was not yet written; it is moved beside the live folder as `.plugin-kept-` followed by a code, outside the History copy that Packdeck later deletes, the notice names that place, and the plugin is rebuilt from the yeses that stand. A plugin moved aside is deleted only while it is still the folder, with the contents, that was recorded, and anything left of that storage, a replaced folder or an entry Packdeck did not record, is moved beside the live folder as `.plugin-kept-` too, never left inside the History copy. A retry judges the saved plugins still headed for the live folder again against the withdrawals recorded by then. A live folder is compared with the saved one only after the saved one matches what the set saved, and one that does not is kept, not discarded. The place a live folder was moved to is named in the notice even when the recovery then stops. That place is named once a file is in it, and again by every later recovery that finds it recorded and filled, such as one after a restart or one run after the notice was read, whether the files were moved by the saved plugins' cleanup or the saved tree was already back, worded as kept, not as a finished recovery, and a notice that arrives while another action's result is shown is added to it. An Undo that was refused while a Grok Build terminal folder it owned was set aside is retried on the same History entry after recovery, which rebinds the entry to the tree that came back only while it is still the tree and folder checked just before it moved. A refused rebuild leaves the plugins it touched off their paths; an engine that started in between and made an empty generated folder does not stop the recovery from finishing; after the rebuild the newest set in History follows the rebuilt folders, taking each new state from the writes the rebuild checked and not from a fresh read, so a file added meanwhile is never adopted and Undo still sees only what Packdeck itself changed; a stop or refusal before then is retried by the next write. A plugin slot that someone else filled meanwhile is left as it is. That rebuild touches only a plugin that is the one its published record names, with the contents that record lists, and a Grok Build terminal folder Packdeck still holds copied only from such a plugin. It names anything else it left as it is beside the result of the operation that ran recovery, or after the command for one whose result has no place for it, apart from a pending record, which is reported where recovery could not finish. Finishing the yes record can be restarted after a stop, and it uses only the bytes it checked. If a file Packdeck wrote has since changed, recovery leaves that file alone and keeps its recovery copy.

If an agent's folder stops opening, disappears or turns up empty while Packdeck writes a set, undoes it or cleans up after it, the rest of that work goes on without the folder. What Packdeck still owes there waits in `.plugin-waiting.json` in its home, and only a change to a file named there is held up. While the folder is gone or another one stands in its place, every switch, whether of a skill, profile, hook, subagent, command or tool server, a yes given or taken back, changes to a profile, change sets, Undo, All off and Restore leave it out just as they do a closed folder. Their result says so and how to settle it: if the folder will not come back, move `.plugin-waiting.json` elsewhere, and Packdeck goes on without it. A skill, subagent, command, hook or tool server that Packdeck switched off there stays off and on record until the folder is back: Restore names each one it did not put back, and switching one on by itself is refused. The refusal of the set names each file that is still as the set wrote it, and the result of a set that took effect names the folder where recovery copies are left. Each locked write, the app's refresh included, first looks whether the folder opens again, and if so finishes there before it does anything else. A drive mounted again under another device number still counts as the same folder. A file that changed before then stays as it is and is named, while a check Packdeck could not make, such as one of the access rules that timed out, is made again by the next locked write. For an agent's settings Packdeck keeps its record of what the set wrote, so a switch or Restore takes out only that; for anything else the notice also names the recovery copy.

The desktop app applies only the checked version. Review it again if a referenced profile, pack, import draft, or quarantine copy or destination changes. For skills installed in an agent's own folder, that means a skill a profile holds was edited, removed, can no longer be read or had a file's permissions changed, an agent started or stopped loading its own copy of one, or a settings line that keeps a skill switched off was taken out. For your own subagents and commands, it means one a profile holds was edited, or the profile's plugin would now leave it out or bring it back. A clash between profiles that came or went since the check, such as when you switch a library skill back on, stops the change too. A change in your settings that puts a profile's hook on standby or takes it off standby also needs a new check, because it changes the command the plugin runs. Any other skill, subagent or command can come, go or close without stopping the change. The refusal names what changed since the check, unless Packdeck restarted in between or another Packdeck made the check. A profile switch's dialog then checks again, and pressing Turn on or Turn off again applies the preview it shows now.

[Ask Packdeck](create.md#ask-packdeck) makes a change set from a conversation: an answer may carry one set, which shows on a change card under the answer with the same check, and applies only when you press Apply there. A logo link in that set is fetched once, when the answer arrives, and the answer keeps the image; checking the set again or Apply never reaches the link. Its Undo takes back that set while it is the newest in History.

### Staged sets

`packdeck plugins stage <file>` is how a coding agent hands a set to the person; the [`packdeck-change` skill](build-with-your-own-agent.md#change-packdeck-from-your-agent) runs it. Staging checks the set and, when the check passes, keeps it under `staged-sets/` in the Packdeck home, marked as made by a coding agent, with the file's name and text as staged. It writes nothing else: the plugin list, profiles, packs, History and every agent's settings stay as they were. A refused set, one that touches the locked core among them, names the operation and why, and is not kept.

The change card in the desktop app's Plugins view shows each staged set with its operations, the check as it reads now and the staged file. While any set waits for Apply or Discard, **Needs you** on Home holds one row that names it, or counts several; **Review** opens the change card, and Home itself applies nothing. When the staged sets cannot be read, the row says so and gives the reason. A logo link in a staged set is fetched once, when it is staged; the check and Apply never reach the link.

- **Apply** on the card is the only way to apply a staged set. It applies the set only while the check reads as the card showed it, and through the same steps and History as any other set. No `packdeck` command applies a staged set, and the engine refuses an Apply that is not marked as the person's. When Apply stops and puts everything back, for example because another program changed an agent's folders meanwhile, the card says why and offers the set again with a fresh check. When Packdeck could not put everything back, or could not confirm that the set was applied, the card says **Not recorded** and offers only Close.
- **Undo** on the card takes back the applied set while it is the newest in History, as `packdeck plugins undo` does.
- **Discard** drops a set that was not applied; **Close** takes a decided set off the card, and an applied one stays in History.

A set nobody decides on is dropped after a day, and a decided one a day after its decision. At most 20 sets wait at a time, and a staged file holds at most 64 KB.

This keeps an agent from applying its own set as one of its ordinary steps; it is not a sandbox. A program that runs as the person can still run `packdeck plugins apply` or change Packdeck's files.

## History and Undo

History keeps the last 20 sets (`plugin-history.json`, with their copies in `plugin-history/`). `packdeck plugins undo` and the Undo button revert the newest set only. Direct profile, pack, skill, part, and restore switches outside change sets are recorded separately in `switch-receipts.json` (last 20) and shown beside Change set history as **Direct switch receipts** in Plugins with recovery links to Restore.

Undo puts every file and folder the set changed back to the bytes it had before: the plugin list, the profiles, packs the set added or removed, the import draft an added pack came from, quarantined skills, and, for a set that switched a profile or changed one that is on, the settings journal, the generated plugins, its backups and the agents' settings files, including the Grok Build terminal's `config.toml`, Pi's `settings.json` and the Grok Build terminal plugin folders Packdeck published or removed, with Packdeck's record of owning each folder. These exceptions keep your approvals, hooks and Restore intact:

- A withdrawn yes is never given again. Undo restores the pack and profile together. It rebuilds any saved generated plugin that would otherwise contain withdrawn hooks or tool servers, or leaves it out if its profile no longer exists. If a cached native copy still holds those parts, Undo does not turn that copy back on. Undo makes a Grok Build terminal plugin folder again from the generated plugin it has just checked, in the form Packdeck publishes for the Grok Build terminal. The folder leaves out any part whose yes was taken back since, and Packdeck records that it owns the folder it installed. Undo refuses to restore the copy in two cases: a Grok Build terminal folder that is no longer the exact one Packdeck published, and a generated plugin that changed or disappeared after Undo verified it. The first case covers, for example, a folder someone replaced with the same bytes: its recorded identity and bytes are checked.
- When Undo puts back a profile plugin, it checks the hooks you now run yourself. If you added the same hook in Claude Code, Codex or the Grok Build terminal, Undo keeps your edit and leaves the matching pack hook out or puts it on standby. This also applies to a Grok Build plugin folder the set left unchanged, while Packdeck still owns it.
- Packdeck runs native registration after it commits the set in History. Undo does not rerun agent commands in reverse or overwrite settings those commands changed. It leaves settings for unverified Antigravity copies alone. Packdeck keeps verified install records, deferred settings entries, the values it last wrote for Codex when Undo leaves `config.toml` alone, and their backups for `packdeck restore`, even through older Undos that did not touch those settings. It keeps checking earlier agent homes where native copies may remain, and tells you what to reload.
- While Packdeck cannot open an agent's own folder, such as `~/.claude`, or a folder of its subagents, Undo puts back everything outside it and names that folder. It does the same when an agent's own folder is empty although Packdeck has something there on record, or when a generated Grok Build terminal plugin folder (such as `~/.grok/plugins/pd-daily`) or `~/.grok/plugins` itself cannot be opened: it leaves the closed plugin and its Grok `config.toml` setting untouched, reverts everything else, names what it could not open, and keeps its record of what it wrote there. Your next profile switch once the folder opens or its files are back brings it up to date.

Undo is all or nothing. Packdeck leaves the set in History and saves none of the proposed reversals when:

- an earlier agent command may still be running;
- an agent settings file is read-only, has another hard link, or Packdeck cannot keep its permissions, owner, group or custom access rules;
- a file it would put back was changed after Packdeck last wrote it, even before the set reached History;
- a later scan created an inventory for an initially empty folder that Undo would unregister;
- a later import or custom folder now needs a library folder that Undo would give back to another source;
- a pack it would take away is now in a profile, has switches or a quarantined skill, or was given a yes;
- the set moved a skill into or out of a folder Undo would leave out, or changed a skill's own setting there. Nothing later would bring those up to date.

## Commands

```
packdeck plugins [list] [--kind <kind>]
packdeck plugins inspect <code:id>
packdeck plugins deny <code:id>
packdeck plugins on <id>
packdeck plugins off <id>
packdeck plugins check <file>
packdeck plugins stage <file>
packdeck plugins apply <file>
packdeck plugins history
packdeck plugins undo
```

For `code:` IDs, `on` and `off` resume or pause an existing approval without a change set. For other IDs they apply a set of one switch. `check` prints the checked set and exits with 1 when it is refused. `stage` keeps a set that passes the check for the desktop app's Apply, as [Staged sets](#staged-sets) describes, and exits with 4 when it is refused; the file it stages holds at most 64 KB. Other change set files over 512 KB are refused. To bind a command-line Apply to a preview, pass its `digest` as `packdeck plugins apply <file> --digest <digest>`. The command checks links again and refuses a different result. The desktop reuses the image from Review without another download.

## What this does not change

Restoring **All agents** first withdraws local code permissions. If that fails, Packdeck still attempts settings repair and reports the withdrawal failure. Restoring one agent or returning switched-off items keeps those permissions and your hook and tool server approvals. The blocking checks, the typed yes for hooks and tool servers, the Save rule for drafts and the import safeguards work as before, and none of them can be switched off here.
