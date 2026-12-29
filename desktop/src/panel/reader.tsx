// Slide-over Inspector drawer: Rendered, Raw, Files, Agents & Security, and Tags tabs without leaving the hub.
import * as React from "react"
import { flushSync } from "react-dom"

import { HarnessIcon } from "@/components/harness-icons"
import { SparklesIcon, CheckIcon, CopyIcon, FileIcon, GitCompareIcon, LockIcon, PlusIcon, ShieldIcon, TagIcon, TerminalIcon, TriangleAlertIcon, XIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import { AgentInspector } from "./agent-inspector"
import { CommandInspector } from "./command-inspector"
import { HookInspector } from "./hook-inspector"
import { CapabilityReach } from "./reach-card"
import { McpInspector } from "./mcp-inspector"
import { SharedHookSwitchDialog } from "./shared-hook-dialog"
import { SharedSubagentSwitch } from "./shared-subagent-switch"
import { SwitchOffAnyway } from "./switch-off-anyway"
import { TerminalLaunchDialog } from "./terminal-launch-dialog"

import { agentName } from "../../../src/harness-registry"
import { librarySkillText, omissionLabel, profileActivity } from "./hub-shared"
import {
  frontMatter,
  grokOnly,
  agentList,
  inProfile,
  installedOn,
  installedPackInfo,
  keptWhy,
  lockReasons,
  NO_READER_NOTE,
  packName,
  readerless,
  packTitle,
  skillTagKey,
  switchedCopies,
  tagBadgeClass,
  type HarnessId,
  SHARED_FOLDER_WARNING,
} from "./model"
import { usePanel, viewOn, type InspectorTab, type ReaderTarget } from "./panel-state"
import { PanelMessage } from "./undo"
import { movesSharedFolder } from "./virtual"
import { builtLabel, builtTitle, Cap, PanelSwitch, SharedSwitchBadge, switchLabel } from "./parts"

// Inline Markdown: code, bold, italic, and links shown as text with their address, since the panel opens no pages.
function inline(value: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  for (const match of value.matchAll(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g)) {
    out.push(value.slice(last, match.index))
    const token = match[0], key = out.length
    if (token.startsWith("`")) out.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith("**")) out.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith("*")) out.push(<em key={key}>{token.slice(1, -1)}</em>)
    else out.push(`${token.slice(1, token.indexOf("]"))} (${token.slice(token.indexOf("(") + 1, -1)})`)
    last = match.index! + token.length
  }
  out.push(value.slice(last))
  return out
}

// The subset of Markdown skill files use: headings, paragraphs, lists and fenced code.
function markdown(text: string): React.ReactNode[] {
  const { description, lines } = frontMatter(text)
  const blocks: React.ReactNode[] = []
  if (description) blocks.push(<div key="lead" className="lead mb-3.5 border-b pb-2.5 text-[12.5px] text-muted-foreground">{description}</div>)
  type List = { tag: "ul" | "ol"; items: string[] }
  let paragraph: string[] = [], list = null as List | null, pre = null as string[] | null
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>); paragraph = [] } }
  const flushList = () => {
    if (!list) return
    const List = list.tag
    blocks.push(<List key={blocks.length}>{list.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</List>)
    list = null
  }
  const flush = () => { flushParagraph(); flushList() }
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flush()
      if (pre) { blocks.push(<pre key={blocks.length}>{pre.map((item) => `${item}\n`).join("")}</pre>); pre = null } else pre = []
      continue
    }
    if (pre) { pre.push(line); continue }
    if (!line.trim()) { flush(); continue }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      flush()
      const Heading = `h${heading[1].length}` as "h1"
      blocks.push(<Heading key={blocks.length}>{inline(heading[2])}</Heading>)
      continue
    }
    const item = /^\s*(?:([-+*])\s+|(\d+)\.\s+)(.*)$/.exec(line)
    if (item) {
      flushParagraph()
      const tag = item[2] ? "ol" : "ul"
      if ((list as List | null)?.tag !== tag) { flushList(); list = { tag, items: [] } }
      ;(list as List).items.push(item[3])
      continue
    }
    flushList()
    paragraph.push(line.trim())
  }
  // An unclosed fence still shows its lines.
  flush()
  if (pre) blocks.push(<pre key={blocks.length}>{(pre as string[]).map((item) => `${item}\n`).join("")}</pre>)
  return blocks
}

const document_ = "document max-w-[640px] leading-relaxed text-sidebar-foreground [overflow-wrap:anywhere] [&_h1]:mb-1 [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:text-foreground [&_:is(h2,h3,h4,h5,h6)]:mt-[18px] [&_:is(h2,h3,h4,h5,h6)]:mb-1.5 [&_:is(h2,h3,h4,h5,h6)]:text-sm [&_:is(h2,h3,h4,h5,h6)]:font-semibold [&_:is(h2,h3,h4,h5,h6)]:text-foreground [&_p]:mb-2.5 [&_:is(ul,ol)]:mb-2.5 [&_:is(ul,ol)]:pl-[22px] [&_ul]:list-disc [&_ol]:list-decimal [&_strong]:text-foreground [&_code]:rounded-[5px] [&_code]:bg-muted [&_code]:px-[5px] [&_code]:py-px [&_code]:font-mono [&_code]:text-xs [&_code]:text-foreground"
// Code blocks are boxed only in rendered Markdown; the Raw view shows the whole file unboxed.
const rendered = `${document_} [&_pre]:mb-2.5 [&_pre]:rounded-[5px] [&_pre]:bg-muted [&_pre]:px-3 [&_pre]:py-2.5 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre-wrap [&_pre]:text-foreground`

const TABS: Array<[InspectorTab, string]> = [
  ["rendered", "Rendered"],
  ["raw", "Raw"],
  ["files", "Files"],
  ["agents", "Agents & Security"],
  ["tags", "Tags"],
]

// A draft's files are read before it is saved, so it has no switches, profiles or tags to show yet.
const DRAFT_TABS: InspectorTab[] = ["rendered", "raw", "files"]

function InspectorAlert({ children }: { children: string }) {
  return (
    <Alert variant="destructive" className="max-h-[35vh] shrink-0 overflow-auto rounded-none border-x-0 border-b-0 border-destructive/30 bg-destructive/10 px-4">
      <TriangleAlertIcon />
      <AlertDescription className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</AlertDescription>
    </Alert>
  )
}

// Goes below the inspector's scrolling part, so no control moves under the pointer when an alert appears.
function InspectorAlerts({ reader }: { reader: ReaderTarget }) {
  const { state } = usePanel()
  return (
    <>
      {state.refusedChange?.reader === reader ? <InspectorAlert>{state.refusedChange.reason}</InspectorAlert> : null}
      {state.clipboardFailed === reader ? <InspectorAlert>Couldn’t copy to the clipboard. Select the text and copy it manually.</InspectorAlert> : null}
    </>
  )
}

export function Reader() {
  const { state, actions } = usePanel()
  const r = state.reader
  if (!r) return null

  if (r.kind === "hook" || r.kind === "agent" || r.kind === "mcp" || r.kind === "command") {
    const label = r.kind === "hook"
      ? `Inspect hook ${r.hookId}`
      : r.kind === "agent"
        ? `Inspect agent ${r.agentId}`
        : r.kind === "mcp"
          ? `Inspect MCP server ${r.mcpId}`
          : `Inspect command ${r.commandId}`
    return (
      <Dialog open onOpenChange={(open) => { if (!open && !state.terminalTarget && !state.confirmSharedHook) actions.closeReader() }}>
        <DialogContent
          showCloseButton={false}
          aria-label={label}
          className="inspector-drawer top-0 right-0 bottom-0 left-auto flex h-full w-full max-w-[680px] translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-l bg-background p-0 shadow-xl sm:max-w-[680px]"
        >
          {r.kind === "hook" ? <HookInspector key={r.hookId} hookId={r.hookId} />
            : r.kind === "agent" ? <AgentInspector key={r.agentId} agentId={r.agentId} />
            : r.kind === "mcp" ? <McpInspector key={r.mcpId} mcpId={r.mcpId} />
            : <CommandInspector key={r.commandId} commandId={r.commandId} />}
          <InspectorAlerts reader={r} />
          <PanelMessage />
        </DialogContent>
        {state.sharedSwitch ? <SharedSubagentSwitch asked={state.sharedSwitch} /> : null}
        {state.terminalTarget ? <TerminalLaunchDialog target={state.terminalTarget} /> : null}
        {state.confirmSharedHook ? <SharedHookSwitchDialog confirm={state.confirmSharedHook} /> : null}
      </Dialog>
    )
  }

  return <SkillReader r={r} />
}

function SkillReader({ r }: { r: Extract<ReaderTarget, { skill: string }> }) {
  const { labels } = usePanel()
  const { state, set, packFor, installed, tags, getSkillDuplicates, target, memberSkills, enabled, profiles, actions } = usePanel()
  const [tagDraft, setTagDraft] = React.useState("")
  const showTags = Boolean(r && state.inspectorTab === "tags")
  const allLibraryTags = React.useMemo(() => showTags
    ? [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)) : [], [showTags, tags])
  // Each showing of a file in the inspector is a visit of its own. A Copy result belongs to the visit it was made on, and
  // only the latest Copy shows one: a write that finishes after the person left the file, even if they came back to it,
  // or after a later Copy started, shows nothing.
  const [visit, setVisit] = React.useState({ reader: r, file: state.file, id: 0 })
  if (visit.reader !== r || visit.file !== state.file) setVisit({ reader: r, file: state.file, id: visit.id + 1 })
  const visitShown = React.useRef(visit.id)
  React.useLayoutEffect(() => { visitShown.current = visit.id }, [visit.id])
  const [copyResult, setCopyResult] = React.useState<{ status: "copied" | "failed"; visit: number } | null>(null)
  const latestCopy = React.useRef(0)
  // Unmounting when the inspector closes invalidates every still-pending clipboard write.
  React.useEffect(() => () => { visitShown.current = -1; latestCopy.current++ }, [])
  const copyStatus = copyResult && copyResult.visit === visit.id ? copyResult.status : "idle"
  React.useEffect(() => {
    if (copyStatus !== "copied") return
    const timer = window.setTimeout(() => setCopyResult(null), 2000)
    return () => window.clearTimeout(timer)
  }, [copyStatus, copyResult])
  const [copyName, setCopyName] = React.useState("")

  const p = packFor(r.pack)
  const grok = grokOnly(p)
  const busy = state.busy || state.readerRefreshing
  const isMarkdown = /\.(?:md|markdown)$/i.test(state.file)
  const raw = state.inspectorTab === "raw" || !isMarkdown
  const holders = profiles.filter((q) => inProfile(q, r.pack, r.skill))
  const override = state.data?.switches.find((item) => item.packId === r.pack && item.name === r.skill && (!item.relativePath || item.relativePath === r.relativePath))
  const offFor = enabled.agents.filter((agent) => !enabled(r.pack, r.skill, agent, r.relativePath))
  const installedMatch = installed.find((item) => item.packId === r.pack && item.name === r.skill && (!r.relativePath || item.relativePath === r.relativePath))
  const locked = installedMatch && !installedMatch.system ? lockReasons(installedMatch, labels) : []
  const skill = p?.skills.find((s) => s.name === r.skill && (!r.relativePath || s.relativePath === r.relativePath) && (!r.studioKey || s.studioKey === r.studioKey))
  const packSkillRel = skill?.relativePath
  const key = r.key ?? installedMatch?.key ?? skillTagKey(r.pack, r.skill, r.relativePath ?? packSkillRel)
  const skillTags = tags[key] ?? []
  const duplicate = getSkillDuplicates().get(key)
  const info = p ? installedPackInfo(p) : null
  const librarySkill = Boolean(p && !r.draft && !p.libraryOnly && !p.id.startsWith("installed:"))
  const skillEnabled = enabled(r.pack, r.skill, undefined, r.relativePath)
  const activity = librarySkill && skillEnabled && skill ? profileActivity(holders, skill) : undefined
  const activeInProfile = Boolean(activity?.activeInProfile)
  const reach = librarySkill ? enabled.reach(r.pack, r.skill, enabled.agents, !skillEnabled) : []
  const kept = librarySkill ? enabled.kept(r.pack, r.skill) : []
  const stillHas = kept.length ? `, but ${agentList(kept)} still ${kept.length === 1 ? "has" : "have"} ${r.skill}` : ""
  const grokSettings = librarySkill ? enabled.grokSettingsOff(r.pack, r.skill) : undefined
  const elsewhere = librarySkill ? enabled.offElsewhere(r.pack, r.skill, r.relativePath) : []

  const copy = async () => {
    const attempt = { id: ++latestCopy.current, visit: visit.id }
    const finish = (status: "copied" | "failed") => {
      if (attempt.id !== latestCopy.current || attempt.visit !== visitShown.current) return
      set({ notice: status === "copied" ? "Copied" : "" })
      // Drawn at once, as set draws the notice, so the button or alert and the notice change together.
      flushSync(() => setCopyResult({ visit: attempt.visit, status }))
    }
    try {
      await navigator.clipboard.writeText(state.text ?? "")
      finish("copied")
    } catch {
      finish("failed")
    }
  }

  const addTagsFromDraft = () => {
    const additions = tagDraft.split(",").map((t) => t.trim()).filter(Boolean)
    if (!additions.length) return
    actions.setSkillTags(key, [...skillTags, ...additions])
    setTagDraft("")
  }

  let addHere: React.ReactNode = null
  if (!grok && target && !inProfile(target, r.pack, r.skill)) {
    addHere = memberSkills(target).some((x) => x.name === r.skill)
      ? <Badge variant="warning" title={`${target.name} already holds a skill with this name`} className="h-auto max-w-full self-start whitespace-normal [overflow-wrap:anywhere]">{`Name taken in ${target.name}`}</Badge>
      : <Button variant="outline" size="sm" className="h-auto min-h-7 max-w-full self-start text-left whitespace-normal [overflow-wrap:anywhere]" disabled={busy} onClick={() => actions.addMember(r.pack, r.skill, r.relativePath)}><PlusIcon data-icon="inline-start" />{`Add to ${target.name}`}</Button>
  }

  const stateLabel = (status: string) =>
    status === "on" ? "On"
    : status === "off-packdeck" ? "Off (Packdeck)"
    : status === "quarantined" ? "Quarantined"
    : status === "off-external" ? "External off"
    : status === "custom-external" ? "Custom"
    : status === "on-elsewhere" ? "Still on"
    : "Read-only"

  return (
    <Dialog open={Boolean(r)} onOpenChange={(open) => { if (!open && !state.terminalTarget && !state.confirmOff) actions.closeReader() }}>
      <DialogContent
        showCloseButton={false}
        aria-label={`Inspect ${r.skill}`}
        className="inspector-drawer top-0 right-0 bottom-0 left-auto flex h-full w-full max-w-[680px] translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-l bg-background p-0 shadow-xl sm:max-w-[680px]"
      >
        <div className="flex items-start gap-2.5 border-b bg-surface px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              {r.pack.startsWith("installed:") ? <HarnessIcon packId={r.pack} className="size-4 shrink-0 text-foreground" /> : null}
              <DialogTitle className="truncate text-base font-semibold [overflow-wrap:anywhere]">{r.skill}</DialogTitle>
              {installedMatch?.system ? <Badge variant="secondary">System</Badge> : null}
              {p?.builtWithAi ? <Badge variant="brand" title={builtTitle(p.builtWithAi)}>{builtLabel(p.builtWithAi)}</Badge> : null}
              {r.draft ? <Badge variant="secondary">Draft, not saved</Badge> : null}
              {installedMatch?.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
            </div>
            <div className="sub truncate text-xs text-muted-foreground">
              {r.draft ? "Staged files, read before anything is saved" : p ? `${packTitle(p)} · ${info ? info.compactPath : (p.author || "Skill")}` : `${r.pack} · Skill`}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {r.draft ? null : <SharedSwitchBadge pack={r.pack} name={r.skill} copies={switchedCopies(p, r.skill)} reach={reach} />}
            {librarySkill ? (
              <Badge variant={activity?.missingFor?.length ? "warning" : activeInProfile ? "success" : "secondary"} title={activity?.omissions?.map(omissionLabel).join("; ")}>
                {librarySkillText({ isOn: skillEnabled, ...activity })}
              </Badge>
            ) : null}
            {r.draft ? null : <PanelSwitch
              checked={installedMatch && locked.length ? installedOn(installedMatch) : skillEnabled}
              allowedOnly={librarySkill && skillEnabled && !activeInProfile}
              label={switchLabel(`Switch ${r.skill}`, switchedCopies(p, r.skill), r.pack, reach)}
              disabled={busy || locked.length > 0 || Boolean(installedMatch?.system) || Boolean(installedMatch && readerless(installedMatch) && !installedMatch.quarantined)}
              onChange={() => actions.toggleSkill(r.pack, r.skill, r.relativePath)}
            />}
            {r.draft || !viewOn(state.data, "studio") ? null : (
              <>
                <Button variant="outline" size="sm" disabled={busy} title="Copy this skill to a new thread and ask an AI to improve the copy; the original is never changed" onClick={() => actions.improve(r.pack, r.skill, installedMatch?.relativePath ?? r.relativePath, "improve", undefined, r.studioKey)}>
                  <SparklesIcon data-icon="inline-start" />Improve with AI
                </Button>
                <Button variant="outline" size="sm" disabled={busy} title="Copy this skill to a new thread under a new name; the original is never changed" onClick={() => actions.improve(r.pack, r.skill, installedMatch?.relativePath ?? r.relativePath, "fork", undefined, r.studioKey)}>
                  Fork
                </Button>
                {state.copyFailed && state.copyFailed.studioKey === r.studioKey && state.copyFailed.pack === r.pack && state.copyFailed.skill === r.skill && state.copyFailed.relativePath === (installedMatch?.relativePath ?? r.relativePath) ? (
                  <form className="flex items-center gap-1.5" aria-label="Name the copy" onSubmit={(e) => { e.preventDefault(); const f = state.copyFailed!; actions.improve(f.pack, f.skill, f.relativePath, f.mode, copyName.trim(), f.studioKey) }}>
                    <Input aria-label="Name for the copy" placeholder="a-new-name" className="h-8 w-40 text-xs" value={copyName} onChange={(e) => setCopyName(e.target.value)} />
                    <Button type="submit" size="sm" disabled={busy || !copyName.trim()}>Copy under this name</Button>
                  </form>
                ) : null}
              </>
            )}
            <Button variant="outline" size="sm" disabled={state.text === null || Boolean(state.readerError)} onClick={copy}>
              {copyStatus === "copied" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
              <span aria-live="polite">{copyStatus === "copied" ? "Copied" : "Copy"}</span>
            </Button>
            <Button variant="ghost" size="icon-sm" aria-label="Close inspector" data-focus-key="close-inspector" onClick={actions.closeReader}>
              <XIcon />
            </Button>
          </div>
        </div>

        {locked.length ? (
          <div data-testid="inspector-lock" className="flex items-start gap-2 border-b bg-surface px-4 py-2 text-xs">
            <LockIcon className="mt-0.5 size-3 shrink-0 text-muted-foreground" />
            <span className="shrink-0 font-semibold">Locked</span>
            <div className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{locked.map((reason) => <p key={reason}>{reason}</p>)}</div>
          </div>
        ) : null}
        {copyStatus === "failed" && <p role="alert" className="px-4 py-2 text-sm text-destructive">Couldn’t copy to the clipboard. Select the text in Raw and copy it manually.</p>}
        <div className="flex flex-wrap items-center gap-1 border-b bg-surface px-4 py-1.5">
          <div role="tablist" aria-label="Inspector sections" className="flex flex-wrap items-center gap-1">
            {TABS.filter(([id]) => !r.draft || DRAFT_TABS.includes(id)).map(([id, label]) => {
              const active = state.inspectorTab === id
              return (
                <Button
                  key={id}
                  type="button"
                  role="tab"
                  aria-label={label}
                  aria-selected={active}
                  variant={active ? "secondary" : "ghost"}
                  size="sm"
                  data-focus-key={`inspector-tab:${id}`}
                  onClick={() => set({ inspectorTab: id })}
                  className={`h-7 px-2.5 text-xs ${active ? "font-semibold text-foreground" : "text-muted-foreground"}`}
                >
                  {label}
                  {id === "files" && state.files.length ? <span className="ml-1 font-mono text-[10.5px] opacity-70">{state.files.length}</span> : null}
                  {id === "tags" && skillTags.length ? <span className="ml-1 font-mono text-[10.5px] opacity-70">{skillTags.length}</span> : null}
                </Button>
              )
            })}
          </div>
          {!r.draft ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-focus-key="inspector-test-terminal"
              data-testid="inspector-test-terminal"
              onClick={() => actions.openTerminalTest({
                kind: "skill",
                packId: r.pack,
                name: r.skill,
                ...(installedMatch?.relativePath ?? r.relativePath ? { relativePath: installedMatch?.relativePath ?? r.relativePath } : {}),
                ...(r.studioKey ? { studioKey: r.studioKey } : {}),
              })}
              className="ml-auto h-7 gap-1.5 px-2.5 text-xs"
            >
              <TerminalIcon className="size-3.5" />Test in terminal
            </Button>
          ) : null}
        </div>

        <div className="doc-scroll min-h-0 flex-1 overflow-auto p-4">
          {state.inspectorTab === "rendered" || state.inspectorTab === "raw" ? (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <code className="truncate font-mono">{state.file || "No file"}</code>
                {!isMarkdown && state.file ? <span className="font-mono text-[11px]">Raw text</span> : null}
              </div>
              {state.readerError ? (
                <Alert variant="destructive">
                  <AlertDescription>{state.readerError}</AlertDescription>
                </Alert>
              ) : state.text === null ? (
                <p className="text-xs text-muted-foreground">Loading…</p>
              ) : raw ? (
                <div className={document_}><pre className="raw font-mono text-xs whitespace-pre-wrap">{state.text}</pre></div>
              ) : (
                <>
                  {state.skillDetails ? (
                    <>
                      {state.skillDetails.context === "fork" || state.skillDetails.agent ? (
                        <section aria-label="Skill agent binding" className="rounded-md border bg-surface p-3 text-xs [overflow-wrap:anywhere]">
                          <Cap>Skill agent binding</Cap>
                          {state.skillDetails.context === "fork" ? <p>Claude Code runs this skill in a separate agent context.</p> : null}
                          {state.skillDetails.agent ? <p>Declared agent: <code className="font-mono">{state.skillDetails.agent}</code></p> : null}
                        </section>
                      ) : null}
                      <CapabilityReach reach={state.skillDetails.reach} scope="This check reads the skill instructions, not the rest of the pack." />
                    </>
                  ) : null}
                  <div className={rendered}>{markdown(state.text)}</div>
                </>
              )}
            </div>
          ) : null}

          {state.inspectorTab === "files" ? (
            <div className="flex flex-col gap-2">
              <Cap>{r.draft ? "Staged files" : "Skill files"}</Cap>
              <div className="flex flex-col gap-1">
                {state.files.map((file) => (
                  <Button
                    key={file}
                    variant={state.file === file ? "secondary" : "ghost"}
                    size="sm"
                    aria-pressed={state.file === file}
                    data-focus-key={`file:${file}`}
                    className="h-auto min-h-8 justify-start py-1.5 text-left font-mono text-xs font-normal whitespace-normal [overflow-wrap:anywhere]"
                    onClick={() => {
                      actions.readFile(file)
                      set({ inspectorTab: /\.(?:md|markdown)$/i.test(file) ? "rendered" : "raw" })
                    }}
                  >
                    <FileIcon data-icon="inline-start" />{file}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {state.inspectorTab === "agents" ? (
            <div className="flex flex-col gap-4">
              <section className="flex flex-col gap-2">
                <Cap>Per-agent status</Cap>
                {installedMatch && readerless(installedMatch) ? (
                  <div className="rounded-lg border bg-card px-3 py-2.5 text-xs text-muted-foreground">
                    {NO_READER_NOTE}{installedMatch.quarantined ? " Packdeck moved it; its switch puts it back." : ""}
                  </div>
                ) : installedMatch ? (
                  <div className="flex flex-col gap-1.5">
                    {installedMatch.states.map((st) => {
                      const label = labels[st.harness] ?? st.harness
                      const isOn = st.status === "on" || st.status === "custom-external"
                      const shared = movesSharedFolder(st)
                      return (
                        <div key={st.harness} className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2">
                          <HarnessIcon harness={st.harness} className="size-4 text-foreground" />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold">{label}</div>
                            <div className={`text-[11px] ${shared ? "text-warning-foreground" : "text-muted-foreground"}`}>
                              {shared ? <TriangleAlertIcon className="mr-1 inline size-3 align-[-2px]" /> : null}
                              {stateLabel(st.status)}{st.mode ? ` · ${st.mode}` : ""}{st.detail ? ` · ${st.detail}` : ""}
                            </div>
                          </div>
                          {st.offAnyway ? <Badge variant="warning" className="gap-1 text-[10.5px]"><LockIcon className="size-2.5" />Locked</Badge> : null}
                          {st.status === "on-elsewhere" ? (
                            <Button variant="outline" size="xs" disabled={busy} aria-label={`Put this copy of ${r.skill} back`} onClick={() => actions.toggleInstalled(r.pack, installedMatch.relativePath, true, st.harness as HarnessId)}>Put back</Button>
                          ) : st.canToggle || st.offAnyway ? (
                            <PanelSwitch
                              checked={isOn}
                              label={`Toggle ${r.skill} for ${label}${shared ? `. ${SHARED_FOLDER_WARNING} ${st.detail ?? ""}` : ""}`}
                              disabled={busy}
                              onChange={() => actions.toggleInstalled(r.pack, installedMatch.relativePath, !isOn, st.harness as HarnessId)}
                            />
                          ) : (
                            <Badge variant="warning" className="gap-1 text-[10.5px]"><LockIcon className="size-2.5" />Read-only</Badge>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="rounded-lg border bg-card px-3 py-2.5 text-xs text-muted-foreground">
                    <div className="inspector-override-status font-medium text-foreground">
                      {grok
                        ? `${agentName("grok")}: switched in ~/.grok/config.toml`
                        : (enabled.agents.length ? offFor.length === enabled.agents.length : !enabled(r.pack, r.skill, undefined, r.relativePath)) ? "Packdeck switched it off"
                        : offFor.length && enabled.agents.every((id) => offFor.includes(id) || kept.includes(id)) ? `Packdeck switched it off${stillHas}`
                        : offFor.length ? `Off for ${offFor.map((id) => labels[id]).join(", ")}${stillHas}. Profiles decide for other agents.`
                        : override?.enabled ? "Packdeck switched it on"
                        : kept.length ? `Packdeck switched it off${stillHas}`
                        : "No Packdeck switch: profiles decide"}
                    </div>
                    {kept.length || grokSettings || elsewhere.length ? (
                      <div className="inspector-switch-notes mt-1 text-foreground">
                        {[
                          ...elsewhere.map((where) => `${agentList(where.agents)} ${where.agents.length === 1 ? "stays" : "stay"} off while ${packName(where)} switches ${where.name} off: switching ${r.skill} on here leaves ${where.agents.length === 1 ? "it" : "them"} off.`),
                          ...(kept.length ? [`Kept on for ${agentList(kept)}: ${kept.map((agent) => keptWhy(r.skill, agentList([agent]), enabled.keptPlugin(r.pack, r.skill, agent))).join("; ")}.`] : []),
                          ...(grokSettings === "off-external" ? [`${agentName("grok")} stays off: its own settings switch ${r.skill} off, and switching it on here leaves them as they are.`] : []),
                          ...(grokSettings === "off-packdeck" ? [`Off for ${agentName("grok")} by an entry Packdeck wrote in its settings, which switching ${r.skill} on here takes out.`] : []),
                        ].join(" ")}
                      </div>
                    ) : null}
                    <div className="mt-1">
                      {p?.libraryOnly
                        ? "Library-only manifest pack: cannot be switched on in agents."
                        : `Library pack skill: switches across Claude Code, Codex, and ${agentName("grok")} via profiles or skill overrides. Antigravity supports existing skills and installed-plugin settings only.`}
                    </div>
                  </div>
                )}
              </section>

              <section className="flex flex-col gap-2">
                <Cap>Security &amp; provenance</Cap>
                <div className="flex flex-col gap-1.5 rounded-lg border bg-card px-3 py-2.5 text-xs">
                  <div className="flex items-center gap-2">
                    <ShieldIcon className="size-3.5 text-muted-foreground" />
                    <span>{installedMatch?.system ? "System skill: protected from bulk disable." : "Standard skill: safe to toggle and organize."}</span>
                  </div>
                  {installedMatch?.isSymlink ? (
                    <div className="font-mono text-[11px] text-muted-foreground">
                      Symlink target: {installedMatch.symlinkTarget ?? "linked"}
                    </div>
                  ) : null}
                  {installedMatch?.quarantined ? (
                    <div className="text-[11px] text-warning-foreground">
                      Quarantined in ~/.packdeck/disabled (lossless; restore anytime).
                    </div>
                  ) : null}
                </div>
              </section>

              {duplicate && duplicate.status !== "unique" ? (
                <section className="flex flex-col gap-2">
                  <Cap>Duplicate / shadow status</Cap>
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2.5 text-xs text-warning-foreground">
                    <div className="min-w-0 flex-1">
                      <b className="font-semibold">{duplicate.status === "active-duplicate" ? "Active duplicate load" : duplicate.status === "shadowed" ? "Shadowed skill" : "Symlink alias"}</b>
                      {duplicate.detail ? <div className="mt-0.5 text-foreground">{duplicate.detail}</div> : null}
                    </div>
                    <Button type="button" variant="outline" size="xs" disabled={busy} onClick={actions.runDeduplicate}>
                      <GitCompareIcon data-icon="inline-start" />Deduplicate
                    </Button>
                  </div>
                </section>
              ) : null}

              <section className="flex flex-col gap-2">
                <Cap>In profiles</Cap>
                <div className="flex flex-wrap gap-1.5">
                  {holders.length
                    ? holders.map((q) => <Badge key={q.name} variant={q.on ? "success" : "secondary"}>{`${q.name} · ${q.on ? "on" : "off"}`}</Badge>)
                    : <span className="text-xs text-muted-foreground">None yet</span>}
                </div>
                {addHere}
              </section>
            </div>
          ) : null}

          {state.inspectorTab === "tags" ? (
            <div className="flex flex-col gap-4">
              <section className="flex flex-col gap-2">
                <Cap>Skill tags</Cap>
                <div className="flex flex-wrap gap-1.5">
                  {skillTags.length ? skillTags.map((tag) => (
                    <Badge key={tag} variant="outline" className={`gap-1 pr-1 ${tagBadgeClass(tag)}`}>
                      <TagIcon className="size-2.5" />
                      <span>{tag}</span>
                      <button
                        type="button"
                        aria-label={`Remove tag ${tag}`}
                        disabled={busy}
                        onClick={() => actions.setSkillTags(key, skillTags.filter((t) => t !== tag))}
                        className="ml-0.5 rounded-full p-0.5 hover:bg-background/40"
                      >
                        <XIcon className="size-2.5" />
                      </button>
                    </Badge>
                  )) : <span className="text-xs text-muted-foreground">Untagged</span>}
                </div>
                <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); addTagsFromDraft() }}>
                  <Input
                    aria-label="Add tag"
                    placeholder="Add tag (comma separated)..."
                    className="h-8 flex-1 text-xs"
                    value={tagDraft}
                    disabled={busy}
                    onChange={(e) => setTagDraft(e.target.value)}
                  />
                  <Button type="submit" size="sm" disabled={busy || !tagDraft.trim()}>Add tag</Button>
                </form>
              </section>

              {allLibraryTags.length ? (
                <section className="flex flex-col gap-2">
                  <Cap>Quick-pick existing tags</Cap>
                  <div className="flex flex-wrap gap-1.5">
                    {allLibraryTags.map((tag) => {
                      const has = skillTags.some((t) => t.toLowerCase() === tag.toLowerCase())
                      return (
                        <Button
                          key={tag}
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => {
                            const next = has
                              ? skillTags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
                              : [...skillTags, tag]
                            actions.setSkillTags(key, next)
                          }}
                          className={`h-6 rounded-full px-2.5 text-[11px] ${has ? tagBadgeClass(tag) : ""}`}
                        >
                          {has ? `✓ ${tag}` : `+ ${tag}`}
                        </Button>
                      )
                    })}
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}
        </div>
        <InspectorAlerts reader={r} />
        <PanelMessage />
      </DialogContent>
      {typeof state.confirmOff === "object" && state.confirmOff ? <SwitchOffAnyway skill={state.confirmOff} /> : null}
      {state.sharedSwitch ? <SharedSubagentSwitch asked={state.sharedSwitch} /> : null}
      {state.terminalTarget ? <TerminalLaunchDialog target={state.terminalTarget} /> : null}
    </Dialog>
  )
}
