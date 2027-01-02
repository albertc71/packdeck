# Building with AI

`packdeck stage build` starts a draft for a new skill or plugin written by your own AI app, such as one on your AI subscription.

| Option | Meaning |
| --- | --- |
| `--text` | What it should do |
| `--for` | The agents it is for: `claude`, `codex`, `antigravity`, `grok`; all of them when left out |
| `--kind` | `skill` (the default) or `plugin` |

Then:

1. Run `packdeck stage build --text <request>`.
2. Run `packdeck request <draft-id>`. It prints the whole built-in build prompt, with your words and the agents in it, for you to read and copy. On standard error it also prints the `packdeck send` command that would send the prompt through a connected AI instead. Packdeck sends it only when you run that command (see [AI routes and Send](ai-routes.md)). The fix request below and [review requests](review-requests.md) work the same way.
3. Save the AI's reply, unchanged, as a JSON file and run `packdeck validate <draft-id> --draft <json-file>`. Packdeck runs the built-in checks on it.
4. If there are findings to fix, run `packdeck request <draft-id> --fix`. It prints the fix prompt with the current skill files and findings. Validate its reply, and repeat until the checks pass.
5. Save it. Saving writes the checked files, and only those, as new files in a library pack named `built:<name>`. A build draft made through the `packdeck` command counts as agent-made, so you save it as [Build with your own agent](build-with-your-own-agent.md) describes. No profile holds the pack, so it is off until you add it to one.

The reply is one JSON object with a `name`, a `description` and `files`. It can hold at most 40 UTF-8 text files, 128 KB each and 512 KB in total. The sections below give every rule for replies, fix replies and saving.

## The reply

The reply you save and pass to `packdeck validate <draft-id> --draft <json-file>` is one JSON object with a `name`, a `description` and `files`.

| Rule | Limit |
| --- | --- |
| Number of files | At most 40 UTF-8 text files |
| Size | 128 KB each and 512 KB in total |
| Paths | Relative, with forward slashes |
| Paths may not hold | `..`, a drive letter, a leading slash, a `.git` folder or a name Windows refuses |
| Folder names | No two spellings of one folder that differ only in case |

- The name becomes the pack's name, so it follows the skill name rules.
- A skill reply holds exactly one skill, with all its files in a folder of that name beside its `SKILL.md`.
- A plugin reply has a plugin manifest such as `.claude-plugin/plugin.json` at its top.

## What validate does

1. Packdeck writes the files into a new folder in the draft's scratch as plain files, never links.
2. It refuses the reply if the computer stored any file name differently from the reply.
3. It runs the built-in checks on them.

`packdeck confirm` and later requests refuse files that changed after the checks, including:

- an added `.git` folder the checks never read;
- an added empty folder;
- a preview folder replaced by a link.

## When a reply is refused

A reply that breaks a rule is refused with the reason:

- It names a file by its place in the reply, such as `files[2]`, never by its path or other words of the reply.
- This holds also when the computer cannot write a file; the reason then names the system's error code, such as `ENAMETOOLONG`.
- It leaves the draft's earlier files and findings as they were.

A validate that fails or is stopped before it saves the draft also leaves them as they were.

When the computer cannot set up the Packdeck folder, make a draft folder, save the draft or open or read the reply file, the error names the step and the system error code, never a path.

## Leftover folders and write locks

- Folders an interrupted validate left behind are removed only once a later reply is saved, so a refused reply leaves them too.
- A saved reply whose cleanup cannot finish is still reported saved, with a `cleanupWarning`, and the next validate tries again to remove them.
- A draft step that finished but could not release Packdeck's write lock afterwards is reported the same way. So is one that retired a lock left by a Packdeck process that ended but could not remove it. The next Packdeck write tries again.
- A printed request shows that warning beside its other notes, never in the prompt.
- A draft step that was refused keeps its own reason when the lock cannot be released after it.

## Fix replies

`packdeck request <draft-id> --fix` prints the fix prompt with the current skill files and the current findings about them.

- A finding about no one file, such as a name clash, is included only when every skill it names is shared, under the same sharing rules as a [review request](review-requests.md).
- A plugin's manifest, commands, subagents, hooks and tool server settings are not in it.

The fix reply is marked `"fix": true`, keeps the name and holds skill files only:

- It replaces every skill file.
- It may add a file inside a skill's folder.
- It keeps every other file of the build byte for byte.

A fix reply is refused when:

- it writes one of those other parts, a file outside a skill's folder or a file the kept manifest names as a part;
- its files and the kept parts break the path rules together;
- its restored lines take a file over 128 KB.

A marked reply answers a fix request or a revise request (see [prompts](built-in-checks.md#prompts)). So it is refused, changing nothing, when a skill file cannot be shared, even when the checks found nothing to fix.

### Lines the fix request cleaned

A skill file handed back with the lines the fix request cleaned left as they were keeps its own lines, local paths and the words `BEGIN DATA` and `END DATA` included, where the match is certain:

- A line comes back only when it reads as exactly one line the request showed, and the reply writes it once.
- So a line holding `<local path>` as words stays words, and no private line is written twice.
- A file handed back whole exactly as the request showed it keeps its own bytes, a leading byte-order mark included, however many of its lines were shown the same way.

### Replies without the mark

A reply without the mark replaces the whole preview. So renaming a skill whose name clashes with one already in your library takes a reply without the mark.

## Saving

You can repeat the fix until the checks pass. Saving then writes the checked files, and only those, as new files in a library pack named `built:<name>`, marked `builtWithAi` with the kind, agents, prompt version and number of rounds.

- A build draft made through the `packdeck` command counts as agent-made. You save it with Save in the desktop app, or with `packdeck confirm` and its typed name when the app's Settings allow it, as [Build with your own agent](build-with-your-own-agent.md) describes.
- No profile holds it, so it is off until you add it to one.
- A plugin's commands, subagents, hooks and tool servers are kept in the pack and listed by the checks; a profile that holds a built plugin whole carries them as [Plugin parts](plugin-parts.md) describes, hooks and tool servers only after their own yes.
- A built plugin with commands, subagents, hooks or tool servers but no skills can be added to a profile whole; one holding only a manifest stays in the library.
- The hooks and tool servers a skill's, command's or subagent's front matter declares are listed by the checks as an import's are, and a file a hook's or tool server's command names, refused or not, is never shared in a review or fix request.
