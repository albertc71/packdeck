// The command palette's results (Ctrl+K), loaded on first open: fuzzy search across skills, packs/agents, profiles, and quick actions.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BotIcon,
  CommandIcon,
  CpuIcon,
  FileIcon,
  FolderIcon,
  GitCompareIcon,
  LayersIcon,
  LibraryIcon,
  LinkIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ServerIcon,
  ShuffleIcon,
  SlidersHorizontalIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  SparklesIcon,
  Table2Icon,
  TagIcon,
  WebhookIcon,
} from "@/components/icons"
import { Badge } from "@/components/ui/badge"

import { agentName, HARNESSES, oldAgentNames } from "../../../src/harness-registry"
import { paletteAskAction } from "./create-rules"
import { agentStatusLabel, agentTagKey, commandStatusLabel, commandTagKey, formerStateWords, furtherStateLabels, hookStatusLabel, hookTagKey, hookTitle, mcpStatusLabel, mcpTagKey, omissionLabel, verifiedCommandAgents } from "./hub-shared"
import { agentList, count, fuzzyScoreLowercase, installedPackInfo, packTitle, skillSwitchText, type Snapshot } from "./model"
import { NOT_PICKING, usePanel, viewOn, type Panel } from "./panel-state"

type PaletteItem = {
  id: string
  kind: "action" | "profile" | "pack" | "skill" | "hook" | "agent" | "mcp" | "command"
  title: string
  subtitle: string
  // Found by a search but not shown: the names an agent had before.
  words?: string
  // Words a search also finds it by: a name the title shortens, and what its state was called before.
  also?: string
  badge?: string
  badgeTitle?: string
  icon?: React.ReactNode
  writes?: boolean
  run: () => void
}

export type PaletteResultsProps = {
  id: string
  query: string
  activeIndex: number
  highlighted: React.RefObject<number>
  select: (index: number) => void
  input: React.RefObject<HTMLInputElement | null>
  // The dialog's input holds the focus and hands its keys here, and names the highlighted result it is told.
  keys: React.RefObject<((event: React.KeyboardEvent<HTMLInputElement>) => void) | null>
  onActive: (id: string | undefined) => void
}

// Kept for each snapshot, so opening the palette again does not index a large library again.
const built = new WeakMap<Snapshot, ReturnType<typeof buildItems>>()

function buildItems({ data, set, profiles, bindings, packs, hooks, subagents, mcpServers, commands, tags, labels, getCatalog, latestActions }: Pick<Panel, "set" | "profiles" | "bindings" | "packs" | "hooks" | "subagents" | "mcpServers" | "commands" | "tags" | "labels" | "getCatalog" | "latestActions"> & { data: Panel["state"]["data"] }) {
  const close = () => set({ paletteOpen: false })

  const allItems: PaletteItem[] = [
    {
      id: "action:refresh",
      kind: "action",
      title: "Refresh",
      subtitle: "Rescan agent skill folders, reload snapshot and skill descriptions",
      badge: "Action",
      icon: <RefreshCwIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.refresh() },
    },
    {
      id: "action:all-off",
      kind: "action",
      title: "Turn off all skills",
      subtitle: "Disable all toggleable skills across library packs and installed folders",
      badge: "Action",
      icon: <CommandIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.allPacksOff() },
    },
    {
      id: "action:all-profiles-off",
      kind: "action",
      title: "Turn off all profiles",
      subtitle: "Turn off all active profiles",
      badge: "Action",
      icon: <LayersIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.allProfilesOff() },
    },
    {
      id: "action:new-profile",
      kind: "action",
      title: "New profile",
      subtitle: "Group skills to switch them on together",
      badge: "Action",
      icon: <PlusIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.startCreate() },
    },
    {
      id: "action:save-current-profile",
      kind: "action",
      title: "Save current setup as profile",
      subtitle: "Preview supported active items and list anything kept local",
      badge: "Action",
      icon: <LayersIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.startCaptureProfile() },
    },
    {
      id: "action:ai-ask",
      kind: "action",
      title: "Ask AI about your library",
      subtitle: "Preview a question with your skill list or an attached skill",
      badge: "Create",
      icon: <SparklesIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.studio("ask") },
    },
    {
      id: "action:ai-build-skill",
      kind: "action",
      title: "Ask AI: build a skill",
      subtitle: "Describe a skill; send the request to a connected AI, or copy it and paste the reply back",
      badge: "Create",
      icon: <SparklesIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.studio("build-skill") },
    },
    {
      id: "action:ai-build-plugin",
      kind: "action",
      title: "Ask AI: build a plugin",
      subtitle: "Describe a plugin; send the request to a connected AI, or copy it and paste the reply back",
      badge: "Create",
      icon: <SparklesIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.studio("build-plugin") },
    },
    {
      id: "action:add-from-link",
      kind: "action",
      title: "Add link or folder",
      subtitle: "Review a GitHub link, archive link or local folder before it joins the Library (Add pack)",
      badge: "Action",
      icon: <LinkIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.startAdd() },
    },
    {
      id: "action:ai-mix",
      kind: "action",
      title: "Mix profile with AI",
      subtitle: "Make a new profile from the members of others",
      badge: "Create",
      icon: <ShuffleIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.studio("mix") },
    },
    {
      id: "action:ai-tidy",
      kind: "action",
      title: "Tidy my skills",
      subtitle: "Suggest tags and check for duplicates or drift",
      badge: "Create",
      icon: <TagIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.studio("organize") },
    },
    {
      id: "action:connections",
      kind: "action",
      title: "AI connections",
      subtitle: "Sign in or check which agents can receive requests",
      badge: "Settings",
      icon: <SlidersHorizontalIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openSettingsPage("connections", { focusConnections: true }) },
    },
    {
      id: "action:restore",
      kind: "action",
      title: "Restore agent settings",
      subtitle: "Put back every setting Packdeck changed in your agents",
      badge: "Action",
      icon: <RotateCcwIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); set({ restoreOpen: true, reader: null }) },
    },
    ...(viewOn(data, "ask-packdeck") ? [{
      id: "action:ask-packdeck",
      kind: "action" as const,
      title: "Ask Packdeck",
      subtitle: "Describe a change to your library in your own words (Ctrl+J)",
      badge: "Action",
      icon: <MessageSquareIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.toggleAskPackdeck() },
    }] : []),
    ...(viewOn(data, "loadout") ? [{
      id: "action:loadout",
      kind: "action" as const,
      title: "Go to Loadout",
      subtitle: "Inspect effective loadout, shadow winners, reload status and context cost per agent",
      badge: "View",
      icon: <CpuIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("loadout") },
    }] : []),
    {
      id: "action:plugins",
      kind: "action",
      title: "Go to Plugins",
      subtitle: "Switch parts of Packdeck on or off, inspect Change set history, Direct switch receipts, and Undo",
      badge: "View",
      icon: <PuzzleIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("plugins") },
    },
    {
      id: "action:view-all",
      kind: "action",
      title: "Go to Skills",
      subtitle: "Every skill from your agents and your packs in one list",
      badge: "View",
      icon: <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "skills") },
    },
    {
      id: "action:view-packs",
      kind: "action",
      title: "Group skills by agent or pack",
      subtitle: "Each agent and each pack under its own heading, with its update and Remove",
      badge: "View",
      icon: <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "packs", "skills") },
    },
    {
      id: "action:view-hooks",
      kind: "action",
      title: "Go to Hooks",
      subtitle: "Code that runs by itself. Say yes, take it back or try one safely",
      badge: "View",
      icon: <WebhookIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "hooks") },
    },
    {
      id: "action:view-agents",
      kind: "action",
      title: "Go to Subagents",
      subtitle: "The helpers your agents can call",
      badge: "View",
      icon: <BotIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "agents") },
    },
    {
      id: "action:view-native-plugins",
      kind: "action",
      title: "Go to Plugins that came with your agents",
      subtitle: `Claude Code, Codex, ${agentName("grok")} and Antigravity plugins. Packdeck only reads them`,
      badge: "Read-only",
      icon: <PuzzleIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "native-plugins") },
    },
    {
      id: "action:view-instructions",
      kind: "action",
      title: "Go to Instructions",
      subtitle: "CLAUDE.md, AGENTS.md, GEMINI.md, copilot-instructions.md and rules. Packdeck only reads them",
      badge: "Read-only",
      icon: <FileIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "instructions") },
    },
    {
      id: "action:view-mcp",
      kind: "action",
      title: "Go to Tool servers",
      subtitle: "The MCP servers your agents can use. Say yes, take it back or switch one",
      badge: "View",
      icon: <ServerIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "mcp") },
    },
    {
      id: "action:view-commands",
      kind: "action",
      title: "Go to Commands",
      subtitle: "The slash commands your agents have",
      badge: "View",
      icon: <CommandIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "commands") },
    },
    {
      id: "action:view-coverage-matrix",
      kind: "action",
      title: "Who has what",
      subtitle: "A table of what each agent has",
      badge: "View",
      icon: <Table2Icon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.go("skills", "all", "skills"); set({ skillsLayout: "matrix", ...NOT_PICKING }) },
    },
    {
      id: "action:dedupe",
      kind: "action",
      title: "Deduplicate skills, hooks and agents",
      subtitle: "Apply deduplication to clear duplicate loads across your agents",
      badge: "Action",
      icon: <GitCompareIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.runDeduplicate() },
    },
  ]

  for (const p of profiles) {
    allItems.push({
      id: `profile:${p.name}`,
      kind: "profile",
      title: p.name,
      subtitle: `Profile · currently ${p.on ? "on" : "off"} · click to ${p.on ? "turn off" : "turn on"}`,
      badge: p.on ? "Profile · On" : "Profile · Off",
      icon: <LayersIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.toggleProfile(p.name, !p.on) },
    })
  }

  for (const binding of bindings) {
    if (!binding.profileExists) continue
    const segments = binding.directory.replace(/[\\/]+$/, "").split(/[\\/]/)
    const folder = segments[segments.length - 1] || binding.directory
    allItems.push({
      id: `binding:${binding.directory}`,
      kind: "profile",
      title: `${folder} → ${binding.profile}`,
      subtitle: `Bound folder · ${binding.directory} · switch to ${binding.profile} only${binding.exists ? "" : " · missing folder"}`,
      badge: binding.active ? "Bound · On" : "Bound",
      icon: <FolderIcon className="size-4 text-muted-foreground" />,
      writes: true,
      run: () => { close(); latestActions.current.useProfile(binding.profile, true) },
    })
  }

  for (const pack of packs) {
    const title = packTitle(pack)
    allItems.push({
      id: `pack:${pack.id}`,
      kind: "pack",
      title,
      subtitle: `${count(pack.skills.length, "skill")} · ${pack.source}`,
      words: installedPackInfo(pack)?.searchText,
      badge: pack.id.startsWith("installed:") ? "Agent" : "Pack",
      icon: pack.id.startsWith("installed:")
        ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" />
        : <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.showPack(pack.id) },
    })
  }

  for (const skill of getCatalog()) {
    allItems.push({
      id: `skill:${skill.skill.studioKey ?? skill.key}`,
      kind: "skill",
      title: skill.name,
      subtitle: `${skill.sourceLabel} · ${skill.compactPath}${skill.tags.length ? ` · #${skill.tags.join(" #")}` : ""}`,
      words: skill.sourceHarness ? oldAgentNames([skill.sourceHarness]).join(" ") : undefined,
      // The main switch shows Packdeck's own switch; an agent the engine kept on still runs the skill.
      badge: skill.savedOnly ? (skill.saved?.refresh.length ? "Still on in Grok Build desktop" : "Saved copy")
        : skill.isOn ? skillSwitchText(skill) : skill.kept.length ? `${agentList(skill.kept)} kept on` : skillSwitchText(skill),
      badgeTitle: skill.omissions?.map(omissionLabel).join("; "),
      icon: skill.sourceHarness
        ? <HarnessIcon harness={skill.sourceHarness} className="size-4 text-muted-foreground" />
        : <LibraryIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openReader(skill.packId, skill.name, skill.relativePath, skill.key, skill.skill.studioKey) },
    })
  }

  for (const hook of hooks) {
    const hookTags = tags[hookTagKey(hook)] ?? []
    const harnessNames = hook.harnesses.map((h) => labels[h] ?? h).join(", ")
    allItems.push({
      id: `hook:${hook.id}`,
      kind: "hook",
      title: hookTitle(hook),
      also: hook.name,
      subtitle: `Hook · ${hook.event} · ${hook.kind} · ${harnessNames}${hookTags.length ? ` · #${hookTags.join(" #")}` : ""}`,
      words: oldAgentNames(hook.harnesses).join(" "),
      badge: `Hook · ${hookStatusLabel(hook)}`,
      icon: <WebhookIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openHookInspector(hook.id) },
    })
  }

  for (const agent of subagents) {
    const agentTags = tags[agentTagKey(agent.id)] ?? []
    const harnessNames = agent.harnesses.map((h) => labels[h] ?? h).join(", ")
    allItems.push({
      id: `agent:${agent.id}`,
      kind: "agent",
      title: agent.name,
      subtitle: `${agent.agentKind === "persona" ? "Persona" : "Subagent"}${agent.model ? ` · ${agent.model}` : ""} · ${harnessNames}${agentTags.length ? ` · #${agentTags.join(" #")}` : ""}`,
      words: oldAgentNames(agent.harnesses).join(" "),
      badge: `Subagent · ${agentStatusLabel(agent)}`,
      icon: <BotIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openAgentInspector(agent.id) },
    })
  }

  for (const mcp of mcpServers) {
    const mcpTags = tags[mcpTagKey(mcp.id)] ?? []
    const harnessNames = mcp.harnesses.map((h) => labels[h] ?? h).join(", ")
    const status = mcpStatusLabel(mcp)
    const where = mcp.host ? mcp.host : mcp.sourceKind === "library" ? mcp.packId : mcp.relativePath
    const flags = [
      status,
      ...furtherStateLabels(mcp),
      mcp.declaredIn ? "embedded" : "",
    ].filter(Boolean)
    allItems.push({
      id: `mcp:${mcp.id}`,
      kind: "mcp",
      title: mcp.name,
      subtitle: `Tool server · ${mcp.transport} · ${where} · ${harnessNames} · ${flags.join(" · ")}${mcpTags.length ? ` · #${mcpTags.join(" #")}` : ""}`,
      words: oldAgentNames(mcp.harnesses).join(" "),
      also: formerStateWords(mcp),
      badge: `Tool server · ${status}`,
      icon: <ServerIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openMcpInspector(mcp.id) },
    })
  }

  for (const cmd of commands) {
    const cmdTags = tags[commandTagKey(cmd.id)] ?? []
    const native = cmd.harnesses.map((h) => labels[h] ?? h).join(", ")
    const verified = verifiedCommandAgents(cmd)
    const harnessNames = cmd.sourceKind === "library" && verified ? `On for ${verified}` : native
    const status = commandStatusLabel(cmd)
    const flags = [status, ...furtherStateLabels(cmd)]
    allItems.push({
      id: `command:${cmd.id}`,
      kind: "command",
      title: cmd.slashName,
      subtitle: `Command · ${cmd.sourceKind === "library" ? cmd.packId : cmd.relativePath} · ${harnessNames} · ${flags.join(" · ")}${cmdTags.length ? ` · #${cmdTags.join(" #")}` : ""}`,
      words: [native, ...oldAgentNames(cmd.harnesses), cmd.duplicateStatus.status !== "unique" ? "duplicate" : ""].join(" "),
      also: formerStateWords(cmd),
      badge: `Cmd · ${status}`,
      icon: <CommandIcon className="size-4 text-muted-foreground" />,
      run: () => { close(); latestActions.current.openCommandInspector(cmd.id) },
    })
  }

  // An entry that would only lead into something switched off is not offered. Restore and Add pack stay available.
  const needs = (id: string): string[] =>
    id === "action:ai-mix" ? ["studio", "mix-with-ai"]
    : id.startsWith("action:ai-") ? ["studio"]
    : id === "action:new-profile" || id === "action:save-current-profile" ? ["profiles"]
    : id.startsWith("action:view-") || id.startsWith("pack:") ? ["skills"]
    : id.startsWith("skill:") || id.startsWith("hook:") || id.startsWith("agent:") || id.startsWith("mcp:") || id.startsWith("command:") ? ["inspector"]
    : []
  const offered = allItems.filter((item) => needs(item.id).every((view) => viewOn(data, view)))

  return offered.map((item) => ({
    ...item,
    lowerTitle: item.title.toLowerCase(),
    lowerText: `${item.title} ${item.subtitle} ${item.words ?? ""} ${item.also ?? ""}`.toLowerCase(),
    lowerWords: item.words?.toLowerCase() ?? "",
  }))
}

const OLD_AGENT_NAMES = new Set(oldAgentNames(HARNESSES.map(({ id }) => id)).map((name) => name.toLowerCase()))

function rank(allItems: ReturnType<typeof buildItems>, query: string) {
  const q = query.trim().toLowerCase()
  // Both Grok Build apps' names start alike, so scattered letters alone (416 at most here) would put the wrong app first
  // for a whole old name. A title that starts with the typed words still ranks higher.
  const oldName = OLD_AGENT_NAMES.has(q)
  return !q
    ? allItems.slice(0, 20)
    : allItems
      .map((item) => ({
        item,
        score: Math.max(fuzzyScoreLowercase(q, item.lowerTitle) * 2, fuzzyScoreLowercase(q, item.lowerText), oldName && item.lowerWords.includes(q) ? 500 : 0),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 25)
      .map((entry) => entry.item)
}

export function PaletteResults({ id: resultsId, query, activeIndex, highlighted, select, input, keys, onActive }: PaletteResultsProps) {
  const { state, set, profiles, bindings, packs, hooks, subagents, mcpServers, commands, tags, labels, getCatalog, latestActions } = usePanel()
  const busy = state.busy
  const data = state.data
  const items = React.useMemo(() => {
    let found = data ? built.get(data) : undefined
    if (!found) {
      found = buildItems({ data, set, profiles, bindings, packs, hooks, subagents, mcpServers, commands, tags, labels, getCatalog, latestActions })
      if (data) built.set(data, found)
    }
    return found
  }, [data, set, profiles, bindings, packs, hooks, subagents, mcpServers, commands, tags, labels, getCatalog, latestActions])
  const list = React.useRef<HTMLUListElement>(null)
  const deferred = React.useDeferredValue(query)
  const createOn = viewOn(data, "studio")
  const withAsk = React.useCallback((ranked: ReturnType<typeof rank>, rawQuery: string): ReturnType<typeof rank> => {
    const ask = paletteAskAction(rawQuery, createOn)
    if (!ask) return ranked
    const entry: ReturnType<typeof rank>[number] = {
      id: ask.id,
      kind: "action",
      title: ask.title,
      subtitle: ask.subtitle,
      badge: "Create",
      icon: <SparklesIcon className="size-4 text-brand-foreground" />,
      run: () => { set({ paletteOpen: false }); latestActions.current.openCreateWithAsk(ask.query) },
      lowerTitle: ask.title.toLowerCase(),
      lowerText: `${ask.title} ${ask.subtitle}`.toLowerCase(),
      lowerWords: "",
    }
    return [...ranked, entry]
  }, [createOn, set, latestActions])
  const results = React.useMemo(() => withAsk(rank(items, deferred), deferred), [items, deferred, withAsk])
  const clampedIndex = activeIndex >= results.length ? 0 : activeIndex

  React.useLayoutEffect(() => {
    list.current?.children[clampedIndex]?.scrollIntoView?.({ block: "nearest" })
  }, [clampedIndex, results])

  const options = React.useMemo(() => results.length ? results.map((item, idx) => {
    const disabled = Boolean(item.writes && busy)
    return (
      <li key={item.id} id={`${resultsId}-${idx}`} role="option" aria-selected={idx === clampedIndex} aria-disabled={disabled || undefined}>
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          onMouseMove={() => { if (input.current?.value === deferred) select(idx) }}
          onClick={() => { if (!disabled && input.current?.value === deferred) item.run() }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs disabled:cursor-not-allowed disabled:opacity-50 ${idx === clampedIndex ? "bg-brand-soft text-brand-foreground" : "hover:bg-accent/50"}`}
        >
          {item.icon}
          <div className="min-w-0 flex-1">
            <div className="truncate font-semibold">{item.title}</div>
            <div className={`text-xs text-muted-foreground ${item.kind === "command" ? "line-clamp-2 [overflow-wrap:anywhere]" : "truncate"}`}>{item.subtitle}</div>
          </div>
          {item.badge ? <Badge variant="secondary" title={item.badgeTitle} className="shrink-0 text-xs">{item.badge}</Badge> : null}
        </button>
      </li>
    )
  }) : (
    <li className="px-3 py-6 text-center text-xs text-muted-foreground">No matching skills, profiles, or actions.</li>
  ), [results, resultsId, clampedIndex, deferred, input, select, busy])

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return
    event.preventDefault()
    const typed = event.currentTarget.value
    const current = typed === deferred ? results : withAsk(rank(items, typed), typed)
    const index = highlighted.current < current.length ? highlighted.current : 0
    if (event.key === "Enter") {
      const picked = current[index]
      if (picked && !(picked.writes && busy)) picked.run()
      return
    }
    const step = event.key === "ArrowDown" ? 1 : -1
    select(current.length ? (index + step + current.length) % current.length : 0)
  }

  React.useLayoutEffect(() => {
    keys.current = onInputKeyDown
    onActive(results.length ? `${resultsId}-${clampedIndex}` : undefined)
  })

  return (
    <ul ref={list} id={resultsId} role="listbox" aria-busy={query !== deferred} aria-label="Command palette results" className="m-0 max-h-[min(360px,62vh)] list-none overflow-auto scroll-py-1.5 p-1.5">
      {options}
    </ul>
  )
}
