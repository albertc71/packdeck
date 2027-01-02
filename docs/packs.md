# Packs

How to add a pack of skills, update it, import one from a link or folder, and review a draft before you save it.

## Adding packs

`--skills` limits an add to named folders inside the pack. Repeat it for more than one folder. Packdeck refuses a symbolic link anywhere inside the pack on the way to a folder you name with `--skills` or a path you select in a GitHub URL. Use plain folders and files instead, even if the link points back inside the pack.

When you add or update a pack, Packdeck skips a `plugin.json` that is a link or sits in a linked folder. It still adds the skills and looks for the plugin name and author in other plain manifests.

| Link | What `add` reads |
| --- | --- |
| An existing folder, including `dir/my#folder` or `~/src/github.com/owner/repo` | That folder, not the GitHub repository |
| A skill file | The folder that holds it |
| A commit or a branch | That version |
| `owner/repo#version`, or a GitHub repository link ending in `#version` | That branch, tag or full commit. Any other part after `#`, such as `#readme`, is ignored, and Packdeck says so ([details](importing-skills.md#a-version-at-the-end-of-a-link)) |

- You cannot add the same pack from a different branch.
- Adding the same pack again with `--skills` reads those folders from the copy already on this computer. It is refused if a profile still holds a skill those folders drop. It is also refused if they bring a second, different copy of a skill a profile holds by name, no longer have that skill at the path the profile recorded, or leave out the held skill's folder and bring a different skill of the same name from another folder.
- You cannot give a profile two skills with the same name, or with names that differ only in letter case. If one appears later in a folder the profile holds whole, each agent loads the first of the two (see [Home and your profiles](profiles.md)). If two profiles that are on hold the same name, `status` names both profiles.

## Updating a pack

Press **Check updates** in Library, or run `packdeck update --check`, to check all library packs for a different upstream Git revision. Checking reads public Git refs only: it does not fetch pack files, change active profiles, take back approvals, or require Allow pack updates. Local and other non-Git sources have no upstream commit to compare. An available revision can still leave the files you chose unchanged. Review an available revision through the pack's usual update flow.

Updates are off by default. To update a pack, turn on **Settings → Pack updates → Allow pack updates**, then press **Update** there or **Update pack** on the pack. From the terminal, run `packdeck setting pack-updates on` and then `packdeck update <pack-id>`. Turning updates on, adding a pack again and switching profiles never check for updates.

You see what changes before anything is replaced. When the files differ, Packdeck shows the hooks and tool servers that are new, changed or gone, access the pack did not have, such as the network, new warnings, including new or changed [Claude Code mods](hooks.md#claude-code-mods) (it says when there are more than it lists), and each added, removed and changed file with its changed lines. The same checks read the saved copy and the new one, also for a pack you added directly. **Update** replaces the files; **Not now** leaves the library as it is. The command prints the same review and replaces nothing until you run it again with the value it gives, `packdeck update <pack-id> --apply <review-sha256>`. If the source or the saved copy changed in between, nothing is replaced and you get the new review.

The access lines say what the checks read in the files, not what a run was seen to do. A very long file, a file that is not text and changed lines past the review's limit are named without their lines.

An update reads the original folder or link again, following the branch you selected or the source's default branch. An explicit commit stays pinned. Packdeck reports the old and new commits or content fingerprints, or says the copy is current. For a Git source it compares the Git trees of the chosen skills. Changes to unrelated folders do not count as updates, but changes to plugin files the pack uses do. A pack you added directly keeps its `--skills` folders and picks up new skills inside them. A staged import keeps the chosen skills and their retained files, and does not take every new skill in the source.

Before you update, turn off the profiles that use the pack and withdraw its hook and tool server approvals. An update changes the library, not agent settings. Every hook and tool server of the updated pack waits for your yes again. If a selected skill is missing, a file was edited locally or the fetch fails, the pack is left alone.

Older copies without a saved fingerprint need a matching source or a reproducible Git revision. If the older copy is a direct Git checkout, Packdeck keeps the original in backups the first time it updates it. If Packdeck cannot verify a copy, keep any local edits separately and import it again. Sources chosen by a code parser need a fresh review through Add a link or folder.

## Importing from a link or folder

`packdeck stage import` fetches a public source without an AI connection, inspects its pinned version, and shows its skills, license file and the plugin components it recognises. When you save, Packdeck keeps the commands, subagents, hooks and tool servers of each plugin that holds a chosen skill, as [Importing skills](importing-skills.md) describes.

It takes GitHub links and `owner/repo` shorthand, other public https Git repositories, `.zip`, `.tar.gz` and `.tgz` links, `SKILL.md` links, skills.sh pages, sites with an agent skills index, and plugin `marketplace.json` links. For a local folder, use `stage folder`.

The main safeguards are:

- It refuses http, ssh, `file` and `git://` links, links with credentials and links that need a sign-in.
- It refuses an address on a loopback, private, link-local or other non-public network.
- Every source keeps the 10,000-file, 100 MB and two-minute limits.
- Packdeck never runs npm, npx or any other package manager, install script or command from a source.

[Importing skills](importing-skills.md) lists every source form and every safeguard.

## Drafts

Every import or mix starts as a draft, so you can inspect it before you save. Drafts expire after 24 hours. A build is a draft too, but follows the steps in [Build with AI](building-with-ai.md).

1. Stage it with `stage import`, `stage folder` or `stage mix`. A staged mix lists the whole packs and single skills available from the chosen profiles.
2. Inspect it with `packdeck inspect <draft-id>`, or in the desktop review, where **Capability reach** shows what the files could do (see below).
3. Ask your AI. `request` produces a prompt that works with any provider, for you to copy into your own AI app. Review the request before you share it. Packdeck sends it only when you run `send` (see [AI routes and Send](ai-routes.md)). An import's own request has no prompt and is for copying.
4. Save the response as a JSON file with a `selection` array of the offered codes. For a mix, an optional `name` changes the new profile name.
5. Validate the response before you confirm. Validation rejects unknown choices, conflicts and changed previews. An import that holds no skill, such as a plugin with only hooks, has nothing to choose, so you can confirm it as soon as nothing blocks it.
6. Confirm it with `packdeck confirm <draft-id>`.

**Capability reach** explains clues about hook events, commands, files, private data, content controlled by others, network access and references that can change. Packdeck warns when private data, outside content and network access appear together. This static scan does not run code, predict every behavior or approve any part. In the desktop app, **Safety check** in the panel of a skill, hook or tool server shows the clues for that part. A skill's panel also shows a declared `context: fork` and `agent` binding.

A mix request names every pack, including local folders and private repositories, and each single-skill choice shows the skill name and its pack. Review these names before you share the request.

After you confirm:

- An import is saved but not activated.
- A mix creates one new profile, switched off, and does not change its sources.
- A plugin with no skills, commands, subagents, hooks or tool servers is kept in the library and cannot be added to a profile. One with parts can be added whole.

While an import is fetching, its draft ID appears on standard error. Run `packdeck cancel` with that ID from another command to stop the fetch and remove its scratch files. Cancel tells you if the fetch is still stopping. It also removes a completed draft.
