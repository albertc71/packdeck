# Create

The Create screen holds [Ask](#ask), which is a private conversation, and the [Library Organizer](#improve-fork-and-the-library-organizer), where you review duplicates, drift and suggested tags. [Ask Packdeck](#ask-packdeck) is there too if Settings puts it there. [Improve and Fork](#improve-fork-and-the-library-organizer) in a skill's panel start a copy of a skill without changing the original.

Building a skill or plugin with AI starts a draft thread, and so does mixing a profile (**Mix a profile with AI**, under New on Home). **Add a link or folder** goes through the same review in its own dialog, separate from Create. There you can browse for a local folder, or type a full path or one that starts with `~`.

Each draft thread:

1. shows the whole request before Copy prompt
2. takes the reply you paste
3. shows the checks by file and line, with a works-in row per agent
4. keeps Save off while a blocker stands
5. offers Add to profile after Save

Save keeps only the build on screen. If another reply was checked into the draft after that build was shown, Save refuses and saves nothing.

A thread stays until you delete it, but its draft expires after 24 hours.

Send, beside Copy prompt, takes the request on screen to an agent whose route is ready. The button names the route you used most recently that can take this request, and its menu lists every route with its state.

While a Send runs, you see the route, model, elapsed time, stage and Cancel. The text written so far shows under the request, or in a Live tab if you choose one in Settings. A build reply lists its files and has a Raw reply switch, and any thinking sits in a folded Thinking section. The finished reply is kept on the thread and checked like a pasted one.

If you cancel a Send, or it stops before the route finishes, the text so far stays on the thread as a partial reply. It is never checked and applies nothing. A complete reply that fails the checks is kept as refused, with the reason.

Revise can use Claude Code, Codex or Grok Build. Antigravity takes only build, fix and mix requests. If it asks for a permission during a Send, the question shows under the request with Antigravity's own choices, and the Send waits for you to press one.

Settings lists each agent's route under AI connections:

- Codex and Grok Build have Connect and Disconnect, and show the sign-in link or device code to open in your own browser.
- Claude Code shows whether the installed program is found and signed in. This is checked again each time Settings opens.
- Antigravity shows whether the installed `agy` is found. Packdeck has no sign-in for it.

See [AI routes and Send](ai-routes.md).

## Ask

Ask is a private conversation that remembers what was said. Each request shows the last 20 messages and a list of your skills, unless you untick the list. The list has each skill's name, tags and a short description, with paths and credentials screened out.

A Send or a pasted reply keeps the question and the answer on this computer until you press Delete conversation. They are stored in a folder only your account can open, beside the sign-ins in Packdeck's accounts folder and never in the library. If that folder is a link, or other accounts can open it, Ask reads, writes and deletes nothing and says why. Forget history keeps the thread but leaves what was said so far out of every later request.

**Attach a skill** includes readable text files from one skill, for the next question only. The preview lists what is included and what is left out, and shows the whole request. Packdeck leaves out links, non-text files and possible credentials, and reads at most 128 KiB of attachment content. To check which files belong to the skill, it separately reads up to 128 KiB of local declarations, including declarations inside that folder. If the text it would send changes, Packdeck asks for a fresh preview.

Ask can suggest switching off an installed skill when a Codex setting identifies that exact file. It does not offer switches that affect a name or folder shared by other skills or harnesses. The **Switch off** button names the copy whose Codex setting it changes, and **Keep as is** dismisses the suggestion. The press also updates every profile that is on in the same step, so if one of them holds the skill, Codex gets the profile's copy instead. If Packdeck cannot record the final result, it does not offer the same switch again. Check the Library for the current setting.

## Ask Packdeck

In Ask Packdeck you change the [plugin list](plugins.md) by talking. Press Ctrl+J (Command+J on macOS) or the **Ask Packdeck** button in Create to open or close it. It docks beside every view. In a window 1100 px wide or less it floats over the right of the view, and if **Talk panel** in Settings is set to **Thread in Create**, it opens as a thread there. Its conversations are kept in the same private folder as Ask's, and each lists only its own.

Each message is a request you can read in full before Copy prompt or Send. The request, prompt `change-plan` version 1, holds your message, the conversation so far, each plugin's id, kind, state and one-line description, and the change-set format. It holds no skill file. As in Ask, local paths are screened out and possible credentials are refused. The reply is an answer in plain text and at most one change set, within 64 KB. Any other reply is refused and nothing is kept.

The change set shows on a card under the answer. The card lists each step of the plugin list's check, with an Agent's folders and the skills found there, and has the raw reply folded away. **Apply** applies the set exactly as the card shows it, the way the Plugins view does, and **Discard** sets it aside. If the set is refused, the card gives the reason for each refused operation and offers no Apply, and nothing changes. If Apply stops and puts everything back, the card offers the set again with a new check. After Apply, **Undo** on the card takes the set back while it is still the newest in Plugins' History.

Packdeck makes one call with no tools, so the AI never changes anything itself. Only your press does. A set may also add or remove an [Agent](plugins.md#adding-an-agent). If a reply has a logo link, Packdeck fetches it once, when the reply arrives, with the same checks as the Plugins view, and keeps the image with the answer. The card shows the image, or a letter tile if the link could not be fetched. Later checks and Apply use the kept image and never reach the link again.

## Improve, Fork and the Library Organizer

**Improve with AI** and **Fork** in a skill's panel copy an installed or library skill into a build draft named `<name>-improved` or `<name>-fork`. The original is never written. The thread shows a side-by-side diff against the original's files and names changed line endings. If a file is too long to line up, it shows both sides whole, 500 lines at a time.

Save adds the result as a new local `built:` pack, switched off, without changing any harness settings. Adding the copy to a profile keeps it off until you enable it. Enabling it for one harness makes it available only to that harness in the profile.

If the files still match the copy Packdeck prepared, the pack says **Local copy**. If a reply changed them, **Built with AI** credits the reply that produced the saved version, not reviews, earlier versions or byte-identical replies. For a pasted Revise, Packdeck records the verified request digest without attributing it to a provider.

**Organize library** in Create suggests tags and looks for duplicates. Each request covers one batch of at most 300 skills and 100 KB, with one line per skill. The line has an id local to the request, the name, agents, tags, a description of at most 160 characters with local paths removed, and a 16-hex fingerprint. No skill file leaves your computer. Previous batch and Next batch choose which batch is tagged. Batches can be smaller for skills with many files, so that Packdeck can recheck the selected files just before it saves a reply or applies tags.

Packdeck first shows an audit it makes offline, which scans the library whatever batch you are on. Skills with the same fingerprint are duplicates, and skills with the same name but different fingerprints have drifted. If Packdeck could not scan an installed root completely, it names the root and continues with the others. A skill with a link, or with an unreadable or oversized file, gets no fingerprint and is left out of the audit.

One scan of a skill's files gives both the fingerprint and a separate exact local revision, within limits of 8 MiB read, depth 8 and 2,000 entries. A skill left out of the audit can still be tagged if that revision fits. If the revision cannot be read in full, the skill is left out of tagging too, and the request shows how many were left out.

Packdeck accepts only keys from the request you reviewed. A checked reply stays with that exact batch when you change batches or restart, and an audit update outside the batch does not invalidate it. If Packdeck cannot verify a saved reply, it shows a warning and still shows the audit and the new request. Nothing is tagged until you press Apply for the tags you left ticked.
