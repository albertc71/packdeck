# Review requests

`packdeck request <draft-id> --review security` or `--review compatibility` prints a review prompt for an import or a build. This page says what that prompt shares, what it leaves out, and how it hides local paths. The same sharing rules apply to a [fix request](building-with-ai.md#fix-replies).

Pass the review reply to `check --review`, as [AI review replies](built-in-checks.md#ai-review-replies) describes.

The prompt holds skill files only, in full, as text. It leaves out files that are not UTF-8 text, are too large, are credential stores or hold text that looks like a credential, and names each one with the reason. Your home folder, the Packdeck library folder, the temporary folder and an imported folder are written as `~`, and other local paths as `<local path>`.

## What it shares

It holds skill files only, in full, as text: the files of the chosen skills (all of them before you choose).

- The printed prompt is exactly what you copy.
- A request carries only Packdeck's current findings about the files it shares, never earlier AI replies or findings, and never the draft's source link or folder.
- Request text that looks like a token or private key is refused.

## What stays on your computer

A license, a manifest or a plugin's commands, subagents, hooks and tool servers, and any file a hook's or tool server's command names, or that sits in a folder it names, even inside a chosen skill's folder and also when Packdeck refuses that part, stay on your computer.

- This holds also when the skill's `SKILL.md` sits at the top of the source or of the folder a link selects inside a repository. There `commands/`, `agents/`, `hooks/`, `plugin.json`, `.mcp.json` and `.lsp.json` stay out with or without a manifest, a `SKILL.md` inside them included.
- Files a Git import recorded as links stay out too.
- A skill build holds one skill, so a skill folder named `commands`, `agents` or `hooks` there is shared as a skill.
- Packdeck finds a plugin's parts the way its checks do, including the files a manifest names inside a skill's folder and a plugin nested in one.
- The compatibility table the prompt carries covers skills only.

## Files left out

Packdeck leaves out these files and names each with the reason, writing a credential in a left-out file's name as `[hidden]`:

| Left out | Rule |
| --- | --- |
| Not text | A file that is not UTF-8 text |
| Too large | A file over 128 KB, and files past 512 KB in total |
| Credential stores | A credential store by its name or place, listed below |
| Credentials in text | A file whose text looks like a credential, described below |

### Credential stores

By name or place: `.env`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `.netrc`, `credentials`, `auth.json`, `secrets.json`, `*.tfvars`, `.docker/config.json`, `.aws/credentials`, `.kube/config`, `.ssh/` and the like.

### Text that looks like a credential

A file is left out when its text looks like:

- a token or a private key;
- a Docker login;
- an `Authorization` header or field;
- a credential field such as `password: <value>`, `"token": "<value>"` or, in prose, `the passphrase is <value>`, even across a line break within its paragraph.

A credential field counts when it holds any value written out, including:

- short values;
- values with punctuation, and words after the field name;
- a placeholder followed by more words, such as `required hunter2`.

What does not count:

- a whole placeholder, such as `<your key>`, `${TOKEN}`, `${{ secrets.TOKEN }}`, `%TOKEN%`, `***` or `YOUR_PASSWORD`;
- a type word such as `string`;
- code that reads the value, such as `process.env.TOKEN`, `session.token` or `password = password`.

### Settings files

In a settings file (`.yaml`, `.properties`, `.ini`, `.toml`, `.cfg`, `.conf`, `.env`, `.json`) every written value counts, values that look like code included. Each value is read whole by the format's own rules:

- A JSON file is parsed.
- A key with dotted parts such as `spring.datasource.password` counts as a credential field.
- A list or object under a credential field counts when any value in it is written.
- A key in a `.properties`, `.conf` or `.cfg` file may be followed by spaces instead of `=` or `:`.

These count as written:

- a value on the lines below its key;
- a YAML list written at its key's own indent, such as `password:` followed by `- value`, comment lines between the key and its list included;
- a value continued onto the next line;
- a quoted value that never closes.

### Settings excerpts in other text

Other text, such as build words or a skill's Markdown, can hold a pasted settings excerpt. There these count as written too:

- a value on the lines below its key;
- a value continued onto the next line;
- a JSON value that opens on the line below its key;
- a quoted value that never closes.

A fenced block that names a settings format, such as ```` ```properties ```` or ```` ```yaml ````, is read as that file is. Fences follow Markdown's rules:

- A fence is read also when indented or inside a block quote or a list item. There the space after a quote marker and the indent before the fence may be left out of its lines as Markdown allows.
- A fence ends with its quote or item, one opened on an item's continuation line included, whichever way a list and a block quote nest.
- A tab is counted to the next fourth column, as Markdown counts it.
- A fence marker indented four columns or more is read as indented code, which ends at the next line indented less, so a later settings fence is read on its own.
- A closing marker counts only when indented at most three columns, so one indented further is a line of the block.
- A line such as ```` ```a``` ```` is inline code, since a backtick fence's info string cannot hold a backtick, and opens no fence.

## How local paths are written

### As `~`

Your home folder, the Packdeck library folder, the temporary folder and an imported folder, each with every name under it.

### As `<local path>`

- a quoted path of any kind, whole;
- a quoted name straight under the root, such as `"/Secret Plans.md"`, `"/ Plans.md"` or `"\Plans.md"`, when it holds a dot or any kind of space (a quoted slash command such as `/review` stays);
- any other drive or network path, folder names with spaces included;
- a path under a home folder, such as `~/notes` or `~ann/notes`;
- a path from the root of the current drive, such as `\Users\ann`;
- a `file:` link;
- any other absolute Mac or Linux path outside system folders such as `/usr` and `/etc` (a folder whose name only starts with a system folder's name, such as `/usr Private/plan.md`, is not one), including:
  - one whose first folder holds a space, such as `/My Files/notes/plan` or `/My Files/plan.md`;
  - one whose first folder holds a colon, quote or other mark a Mac or Linux name may hold, such as `/team:alpha/plan.md`;
  - one in angle brackets as a Markdown link writes it, such as `</srv/My Files/plan.md>`, `</plan.md>` or `<\Plans.md>` at the root of the current drive, or standing alone, such as `</My Files>` or `</ Notes>`. Spaces, or a line break carrying its quote markers, are allowed before the bracket, and `\>` or `\/` is read as the mark it escapes. Closing tags are told apart as the next section says.

Prose with a slash command and a later slash, such as `/review then A/B`, reads as such a path too.

A local Markdown link destination written without angle brackets is written whole as `<local path>` too, such as `[notes](/plan.md)`, `[notes](/Plans(2026).md "Notes")` with its balanced parentheses or `[notes]: \plan.md`. This holds also when:

- the link wraps a line before its title or closing parenthesis within the same paragraph or quote (an HTML block such as a `<!--` comment line or a `<pre>` tag ends it, while `<! ` and a space or a closing `</pre>` does not);
- a backslash before a line break escapes nothing;
- its title is a quoted local path.

### Closing tags and angle brackets

A closing tag such as `</b>`, or `</svg:path>` closing an open `<svg:path>` tag, which may run over lines, stays. It stays also when a path follows on its line or a path in its attributes is cleaned.

A tag opens nothing when it is:

- a tag Markdown shows as text;
- inside an HTML comment, a code span, a fence or indented code, including in a quote or list and up to a longer closing fence or the end of its quote or list;
- escaped as `\<svg:path>`;
- written as a link's destination, such as `[x](</svg:path>)`.

A tag inside a complete link's title is title text. It pairs with no tag outside it and leaves the link complete, also when the title sits on the next line or in a quote, the destination holds nested parentheses or the title has leading padding.

A title with no link label before it is read as plain text:

- A bracket in a code span or escaped is not a label delimiter.
- The label, destination and title must stay in one block, such as one list item or one paragraph, or the title is plain text.

Other Markdown rules Packdeck follows here:

- A code span ends with its paragraph, heading, rule or HTML block.
- A list marker on a line indented four columns or more is code or a continuation and opens nothing. So does a marker followed by five or more spaces, whose text is indented code.
- A closing tag ends with a space, tab or line break only.

### Paths that cannot be cleaned

A path written without quotes that runs on into more words cannot be cleaned without guessing where it ends. Examples:

- `/home/ann/Secret Plans for later` (any kind of space between the words);
- `/home/ann/plans.md for later`;
- `file:///home/ann/Secret Plans for later`;
- `file:///home/ann/Secret, Plans for later`;
- `/home/ann/Secret .plans for later`.

Packdeck cannot guess because:

- a dotted name may end a folder's name as well as a file's;
- a name may hold commas or semicolons, several in a row included;
- a Mac or Linux name may hold a colon, question mark or bar, as in `/home/ann/notes:Secret`;
- a word may start with a dot.

The same holds for:

- an angle-bracket link to such a path that does not close on its line, such as `[notes](</My Plans.md) for later`, `[notes](</      My Plans.md) for later` or `[notes](<\My Plans.md) for later`;
- a link to a local path written without angle brackets that never finishes, such as `[notes](/plan.md "Plans for later` with a title that does not close, or a closing parenthesis only in a later block, such as after a heading, a list item or a blank line. Its root is judged with Markdown escapes read, as in `C\:\plan.md`.

A review leaves out the file or finding that holds such a path, and build text or a fix request holding it is refused, so quote such paths.

### Findings and other skills

- A finding about a link to a local path outside the skill writes that path as `<local path>`.
- A clash with a skill already in your library is sent without naming that pack.
- A finding about a link to another skill's file names that skill by kind, never by its folder.

## Characters a reader cannot see

- The prompt writes characters a reader cannot see, terminal control characters included, as `\uXXXX` escapes.
- JSON output and error messages write terminal control characters as escapes too, and each left-out file's name stays on one line.
- `packdeck read --file` prints a skill file's text unchanged.
- The lines `on`, `off`, `skill` and `profile` print about what they changed are not escaped.
