# Importing skills

`packdeck stage import` fetches a public source without an AI connection, inspects its pinned version and shows its skills, license file and recognised plugin components. The draft's `pluginParts.kept` lists the kinds Save keeps and `pluginParts.listedOnly` the kinds it only lists, such as language servers; `ignored` still lists every kind found, for older readers. Saving keeps the commands, subagents, hook and tool server configs, and the files those parts run, of each plugin that holds a chosen skill, or of every plugin in the source when it has no skills to choose, except files the repository stores as links and files in the folder of a skill left out, so choosing one skill saves none of the others. A chosen skill belongs to the nearest plugin above it whose manifest Save keeps, as in the saved pack, or stands as its own when none is above it. A part Save leaves out brings none of its files, and a file Save leaves out is not brought by any part; neither counts against the limit on what one plugin's hooks and tool servers bring. A hook or tool server that names a file Save leaves out could not run in the saved pack, so it is refused and brings no files. This page lists every source it takes and the safeguards around fetching one. The steps after staging are in the README's [Drafts](../README.md#drafts) section.

## Sources

`stage import` accepts:

- a GitHub repository, folder or `SKILL.md` link, or `owner/repo` shorthand;
- `owner/repo@name` or `<git-link>@name`, where `name` is a branch, tag or full commit when the repository has one, and otherwise the one skill to offer;
- `owner/repo#version` or a GitHub repository link ending in `#version`, where `version` is a branch, tag or full commit of the repository (see [A version at the end of a link](#a-version-at-the-end-of-a-link)). Any other part, such as `#readme`, is ignored, and the review says so;
- any public https Git repository link, including GitLab `/-/tree/<ref>/<folder>` links;
- a `.zip`, `.tar.gz` or `.tgz` link, optionally ending in `#sha256=<64 hex characters>`; a different download, or a second pin, is refused;
- a direct link to a `SKILL.md` file;
- a skills.sh skill page, which stages the GitHub repository and skill the page lists;
- a site, or its `/.well-known/agent-skills/index.json`, optionally ending in `#@<skill>`; each file must match the index digest when the index gives one, and comes from the site the index was finally read from, with no redirect off that site;
- a plugin `marketplace.json` link, which lists its entries (see below).

Use `stage folder` for a local folder instead; Packdeck fingerprints it and rejects a changed source before saving.

Choosing one skill from a source, as with `owner/repo@skill`, saves none of its other skills, even one inside the chosen folder.

### A version at the end of a link

These rules also hold for `packdeck add`. An existing folder path wins over GitHub shorthand, even if it is named `owner/repo#version` or contains `github.com/owner/repo`. Use an explicit GitHub URL to fetch the repository instead.

- The part after `#` is a version only on `owner/repo` or a link to a whole GitHub repository. It is a branch or tag the repository has, as `v1.2` or `refs/tags/v1.2`, or a commit's full 40 characters.
- Packdeck saves the version as GitHub's own link to it, such as `https://github.com/owner/repo/tree/v1.2`, so updates and exported profiles keep it.
- Any other part is ignored, left out of the saved source and named with the branch, tag or commit used instead. The desktop app names it in the review, and the command line on standard error.
- A link that already names a version, as a folder link or `owner/repo@name` does, keeps that version, and its `#` part is ignored in the same way.
- A pack an older Packdeck saved with its `#` part holds the default branch's files. It stays on that branch when you update it or add the same link again.

The `#` part of an archive or a site link is not a version: it holds the pin or the skill described above.

### Plugin marketplaces

A `marketplace.json` link lists the marketplace's entries. Stage one entry with `--entry <name>`; each entry becomes its own draft.

Links:

- A GitHub page link or a raw link to the file both work, including a raw link that names the full ref, such as `refs/heads/main`.
- Relative entries need a GitHub link to the marketplace file. For a Grok Build catalog at `.grok-plugin/marketplace.json`, they start in the folder containing `.grok-plugin`, not inside it.
- A relative entry takes no `ref` or `sha`.

Which commit is used:

- When the marketplace file is in a GitHub repository, staging fetches that repository at the file's revision and chooses the entry from the marketplace file in the commit it fetched. That file decides whether the entry exists, whether it is refused, and where it lies.
- A relative entry is staged from that same commit. An entry kept elsewhere is then staged from its own source.
- An entry's `sha` is fetched exactly.

Entries that are refused:

- an entry with a malformed `sha` or `ref`;
- an entry whose Git `url` ends in a `#` part, since its version belongs in `ref` or `sha`;
- a `git-subdir` entry without a `path`;
- an archive entry with a `ref`, `sha` or `path`.

## Link source parsers

A [local code plugin](plugins.md#local-code-plugins) of the source kind turns a link Packdeck does not read by itself into a source on the one host its manifest names. In the desktop app, choose it under **Read the link with**, press **Show destination**, and press **Fetch and review** after reading it. In the command line:

```
packdeck stage import <link> --source code:<name>
packdeck stage import <link> --source code:<name> --destination <value>
```

The first prints the source, any pin and the value that fetches it; nothing is fetched yet. The download keeps every safeguard below, and every redirect and Git connection must stay on the declared host. The parser's approval and the switch for that kind of link are checked again as each lookup, request and connection starts and before the draft is kept. Taking the parser's approval back stops the import. The switch is read only at those points: switched off it stops the next one, but switched off and on again between two of them it does not stop a download already under way. The result is an ordinary draft for you to check and Save. A link given to a parser has no query, no part after `#` and no credential, percent-encoded or not, and its host is not a private name such as one without a dot; the source a parser names meets the same rules. Nothing imported is run.

## A draft's version

| Source | `version` |
| --- | --- |
| Git repository | The Git commit; for an annotated tag, the commit it points to |
| Archive | The SHA-256 of the archive |
| `SKILL.md` link | The SHA-256 of the `SKILL.md` file |
| Skills index | The hash of the fetched files; `provenance` keeps the index's own SHA-256 |

## Links Packdeck refuses

- http, ssh, `file` and `git://` links;
- links with credentials;
- links that need a sign-in;
- marketplace entries of type `npm` or `command` (see [Plugin marketplaces](#plugin-marketplaces)).

## Network safeguards

### Addresses

- Packdeck refuses an address on a loopback, private, link-local or other non-public network.
- It checks the address after DNS and again on every redirect, and connects only to the address it checked.
- Before Git connects, Packdeck follows the repository's redirects itself with the same checks.

### The Git forwarder

Git speaks only to a forwarder Packdeck runs on this computer. Git runs with redirects, proxies, hooks, credential helpers, LFS and other filters, submodules and background maintenance off. Your own Git configuration is not read.

The forwarder:

- serves only requests that carry a random authorization, which Packdeck gives to Git alone and keeps out of the addresses Git passes to other programs and records in its traces; any program that learned it could use the forwarder;
- serves only the smart protocol's two requests for that one repository;
- passes them on over https to the checked address only;
- asks for nothing compressed and refuses a compressed answer;
- stops once the source has sent 100 MB, less room kept for Git's index, and as soon as the import is cancelled or runs out of time.

### How the 100 MB is shared

Every download for one source, including both steps of a marketplace entry kept elsewhere, shares that 100 MB.

The list of refs, including the whole list a host that speaks only version 0 of Git's protocol sends, passes whatever its size, within the 100 MB.

The forwarder also keeps room for Git's index of the pack. It relies on how Git fetches:

- Git keeps what it fetches as one pack rather than unpacking it, so its store grows only with what arrives.
- Git writes its index of the pack only once the whole pack has arrived, and that index grows with the number of objects.
- Git records that it has read the pack's object count, from the pack's first bytes, before it starts the program that stores and indexes the pack.
- A pack can come only in the answer to one of Git's requests that carry a body, and the forwarder reads each request as Git sends it.

So:

1. Until Packdeck has read the count, the forwarder holds what each such answer brings past a fifth of what was left of the 100 MB when the fetch started, however long Packdeck takes to read Git's record.
2. A pack that fits in that fifth and an index for as many objects as it could hold therefore fit in what is left.
3. A count within what a source inside the 10,000-entry limit holds releases the rest, up to the 100 MB less room for that count's index. A larger count stops Git.

### Choosing the version

- Git fetches the chosen commit or tag by its id.
- To find a branch or tag a link names, Packdeck lists the host's refs once, reading the list a line at a time up to 100 MB. It keeps only HEAD, the ref a link names and the best match so far for a folder link, each under its exact name, so a ref whose name merely ends in another's is never taken for it.
- A full commit is chosen before a branch, and a branch before a tag of the same name.
- In a folder link, the longest leading part that names a branch or tag is the version and the rest is the folder.

### Checkout

- Repository links are checked out as plain files, one commit deep.
- Before checkout, Git's store, the files the commit holds and the index checkout writes must fit within the 100 MB together.
- Checkout writes each file exactly as stored: line-ending, `$Id$` and encoding conversions and filters that the source's attributes ask for are off.
- GitHub repository shortcuts are checked out as plain files, and a selected skill containing a shortcut is refused.

## Archives

Packdeck reads archives itself. It refuses:

- unsafe or reserved paths;
- paths longer than 1,024 characters;
- links and devices;
- duplicate or case-colliding names;
- tar extension headers over 64 KB or repeated for one entry;
- archives that expand more than 100 to 1.

## Limits for every source

Every source keeps the 10,000-file, 100 MB and two-minute limits, shared by all the files and archives it reads.

What counts toward the 10,000:

- files;
- folders, each once whether an archive records it, before or after its contents, or only names it as a parent;
- a Git source's folders and submodule placeholders;
- a skills index's folders, including each skill's own folder.

A skills index's file list may not spell one folder two ways.

When the time limit and cancelling are checked:

- before each hostname is looked up, so an import cancelled in its start callback sends no name to a resolver; a lookup already under way when the cancel arrives is not recalled;
- while archives are decompressed, a chunk at a time;
- file by file while names are checked, files are written and hashed, and skills and plugin manifests are found; a cancel from another command is seen there even while that work runs without a pause;
- a Git source is measured before anything is checked out.

## Nothing from a source runs

Packdeck never runs npm, npx or any other package manager, install script or command from a source.
