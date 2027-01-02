# The desktop app

The desktop app in `desktop` runs on Windows, macOS and Linux and follows the system's light or dark theme. [desktop/README.md](../desktop/README.md) explains how to run it and build its installers.

The slim sidebar has Search, Home, Library, Create and Settings, with Approvals (hooks and approvals) and Restore (restore agent settings) below them. Point at one for its full name. An agent shows there only when Packdeck can't open its folder or finds it emptied; Settings lists every agent. Plugins and History open from Settings → Advanced or with Ctrl+K. Loadout is hidden until you enable it under Settings → Display → Loadout view.

The Library, its **View** button and the panel beside the list work as [The Library](library.md) describes, and the command palette as described [below](#search-adding-history-and-settings). In a narrow window the panel covers the list until you close it.

When the app opens, it shows your library as you last saw it, with **Checking…** at the bottom of the window, while it reads the files again. Until that ends you can look around and search, but every switch is locked, and skills show no description yet. The checked library then replaces the saved one. If the check fails, the saved one is taken away and the error is shown. The first time the app opens, and after an update, it shows a loading screen instead.

The app keeps that copy in `last-library.json` in its own settings folder, which only your account can read. It holds what the app's lists show, such as skill names, folder paths and hook commands. The environment values, headers and secret arguments of MCP servers are hidden in it, as they are in the app, but a hook command is kept as you wrote it, with any secret typed into it. Delete the file while the app is closed to start without it.

[Ask Packdeck](create.md#ask-packdeck) opens with Ctrl+J, the Ask Packdeck button in Create, or the search box. It docks beside every view, or opens as a thread in Create if you set **Talk panel** to **Thread in Create** in Settings.

Press Ctrl+F in the Library to search the type you are on. On macOS, use Command in place of Ctrl. **Clear filters** resets the search and filters. **Refresh**, under **View** or in the command palette, reloads the library and scans your agents' skill folders again. While a change runs, a line at the bottom of the window names it. You can still move around, search and read an item's panel, and only actions that write have to wait. Turning off all skills or all profiles asks you to confirm, including from the command palette.

`Batch switch library skills` in Settings (`batchLibrarySwitch` in `settings.json`) controls whether turning several items on or off also switches skills from library packs.

## What you can do in the app

You can add and remove packs, refresh and scan the skills your agents already have, switch installed skills per agent, build and switch profiles, tag skills and read their files. You can manage installed and library MCP servers (`packdeck mcp`) and slash commands and prompts (`packdeck commands`), and add single hooks, agents, MCP servers or commands to profiles or remove them (`packdeck profile add/remove --hook|--agent|--mcp|--command`). You can also restore Packdeck's settings changes.

Before you remove a pack, take its members out of your profiles. If Packdeck manages an agent settings switch for a skill from that pack, also restore settings.

## Search, adding, History and Settings

- **Search or ask:** **Search** in the sidebar, or Ctrl+K, searches skills, hooks, subagents, packs, profiles and actions, including Deduplicate and Plugins/History. Choose a result to open its panel or run the action.
- **Add a link or folder:** Adds a pack from a link or a folder in its own review dialog, separate from Create. It is **Add** in the Library, and is also under New on Home, where you can browse for the folder. Check choices runs the checks on the skills you chose, and Save to library then adds them.
- **Create:** Writes a request for a new skill or plugin and shows it to you in full, so you can copy it into your own AI app. Paste the reply back and Packdeck checks it. It can also send the request for you, as [AI routes and Send](ai-routes.md) describes.
- **Plugins and History:** Open it from **Settings → Advanced** or with Ctrl+K. It lists what Packdeck is made of, including its locked core and local views. Switch a view off and press Apply, and Change set history lists the change with an Undo, next to the Direct switch receipts.
- **Settings:** The basic settings are Display, Pack updates, Custom skill folders (with folder browsing), the detected Agents with a plain explanation of how each is switched, and Restore settings, which puts Packdeck's settings changes back as Restore in the sidebar does. Advanced holds Packdeck modules (Plugins and History), Command line (except in the Microsoft Store package), Switching, Create, AI connections and Diagnostics. Infinitary badges appear only when the Infinitary crew plugin is enabled.

## Keys

Ctrl+K opens the command palette from any view, and Esc closes it. Ctrl+F searches the type you are on when the Library is open. Ctrl+Plus, Ctrl+Minus and Ctrl+0 zoom the window in, out and back to 100%. On macOS, use Command in place of Ctrl.
