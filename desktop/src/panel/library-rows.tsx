// The Library's rows and tiles: a name, one line, the agents and one switch. The tick box and Test in terminal keep
// their space and show under the pointer or the keyboard, so nothing moves.
import * as React from "react"

import { LockIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"

import { visible } from "./code/hidden.ts"
import { previewStart } from "./code/text"
import { withMarks } from "./code/view"
import { AgentStack, COLUMN } from "./home-parts"
import { firstToggleableHookHarness, hookIsReadOnly } from "./hub-shared"
import { EntryFacts } from "./library-facts"
import { tileHeight, useLibraryColumns, useVisibleLines } from "./library-lines"
import { canPick, libraryLines, typeLabel, type EntryKind, type LibraryEntry, type LibraryKind } from "./library-model"
import { modState, type ModRecord } from "./mods-model"
import { useDescription, usePanel, type Panel } from "./panel-state"
import { PanelSwitch, StateWord, switchLabel } from "./parts"

type Actions = Panel["actions"]
type Shared = Pick<Panel, "set" | "latestActions" | "labels"> & { details: boolean }

// Rows are not redrawn when a request starts or ends. Only their controls, which it locks, are.
const Busy = React.createContext(false)

export const PREFIX: Record<EntryKind, string> = { skills: "skill", hooks: "hook", agents: "agent", mcp: "mcp", commands: "command", mods: "mod" }
const ITEM_ATTRIBUTE: Record<EntryKind, string> = { skills: "data-skill-key", hooks: "data-hook-id", agents: "data-agent-id", mcp: "data-mcp-id", commands: "data-command-id", mods: "data-mod-id" }

export function openEntry(actions: Actions, entry: LibraryEntry) {
  if (entry.kind === "skills") actions.openReader(entry.packId, entry.name, entry.record.relativePath, entry.key, entry.record.skill.studioKey)
  else if (entry.kind === "hooks") actions.openHookInspector(entry.key)
  else if (entry.kind === "agents") actions.openAgentInspector(entry.key)
  else if (entry.kind === "mcp") actions.openMcpInspector(entry.key)
  else if (entry.kind === "mods") actions.openModInspector(entry.key)
  else actions.openCommandInspector(entry.key)
}

export function switchEntry(actions: Actions, entry: LibraryEntry) {
  if (entry.control.type !== "switch") return
  const next = !entry.control.on
  if (entry.kind === "skills") {
    if (entry.record.installed) actions.toggleInstalled(entry.packId, entry.record.installed.relativePath, next)
    else actions.toggleSkill(entry.packId, entry.name, entry.record.relativePath)
  } else if (entry.kind === "hooks") actions.toggleHook(entry.key, next, firstToggleableHookHarness(entry.record))
  else if (entry.kind === "agents") actions.toggleAgentEntity(entry.key, next)
  else if (entry.kind === "mcp") actions.toggleMcp(entry.key, next)
  else if (entry.kind === "commands") actions.toggleCommand(entry.key, next)
}

export function testEntry(actions: Actions, entry: LibraryEntry) {
  if (entry.kind === "agents") actions.openTerminalTest({ kind: "agent", id: entry.key })
  if (entry.kind !== "skills") return
  const { installed, relativePath, skill } = entry.record
  const path = installed?.relativePath ?? relativePath
  actions.openTerminalTest({ kind: "skill", packId: entry.packId, name: entry.name, ...(path ? { relativePath: path } : {}), ...(skill.studioKey ? { studioKey: skill.studioKey } : {}) })
}

export function entrySwitchLabel(entry: LibraryEntry) {
  if (entry.kind === "skills") {
    const { canToggle, copies, reach } = entry.record
    const { control } = entry
    return canToggle ? switchLabel(`Toggle ${entry.name}`, copies, entry.packId, reach) : `Toggle ${entry.name}${control.type === "switch" && control.asks ? `. ${control.why}` : ""}`
  }
  return `Toggle ${({ hooks: "hook", agents: "subagent", mcp: "tool server", commands: "command", mods: "mod" } as const)[entry.kind]} ${entry.name}`
}

const above = "relative z-10"
// Hidden by opacity alone, so the space stays, Tab still reaches the control and a screen reader still names it.
// Without a pointer that hovers, such as a touch screen, there is no way to ask, so it always shows.
const onRequest = "opacity-0 group-hover/item:opacity-100 group-has-focus-visible/item:opacity-100 [@media(hover:none)]:opacity-100"

function EntryControl({ entry, tile, latestActions }: { entry: LibraryEntry; tile: boolean } & Pick<Shared, "latestActions">) {
  const busy = React.useContext(Busy)
  const { control } = entry
  if (control.type === "switch") {
    const toggle = <PanelSwitch checked={control.on} allowedOnly={control.idle} profilesUnread={control.profilesUnread} focusKey={`${PREFIX[entry.kind]}-switch:${entry.key}`} label={entrySwitchLabel(entry)} disabled={busy || (control.locked && !control.asks)} onChange={() => switchEntry(latestActions.current, entry)} />
    return <span title={control.locked ? control.why : undefined} className={`${above} flex shrink-0 items-center gap-1.5`}>{control.locked ? <LockIcon aria-hidden="true" className="size-3.5 text-muted-foreground" /> : null}{toggle}</span>
  }
  if (control.type === "waits") {
    return (
      <>
        {tile ? null : <StateWord tone="warn" className="@max-[400px]/list:sr-only">{control.text}</StateWord>}
        <Button variant="outline" size="sm" className={above} aria-label={`Review ${entry.name}`} data-focus-key={`${PREFIX[entry.kind]}-review:${entry.key}`} onClick={() => openEntry(latestActions.current, entry)}>Review</Button>
      </>
    )
  }
  if (control.type === "allowed") return <StateWord tone="ok">Allowed</StateWord>
  if (control.type === "refused") return <StateWord tone="bad" title={control.why}>Refused</StateWord>
  return <StateWord tone={control.warn ? "warn" : "plain"} title={control.why} className={tile ? "shrink!" : ""}>{control.text}</StateWord>
}

type ItemProps = Shared & { entry: LibraryEntry; tile: boolean; selected: boolean; open: boolean; position: number; size: number }

// A tile's bottom line has room for its icons, Test and switch alone, so what is wrong takes its description's second line.
const tileNote = (entry: LibraryEntry) => [entry.control.type === "waits" ? entry.control.text : "", entry.trouble?.text].filter(Boolean).join(" · ")

function Line({ entry, id, tile }: { entry: LibraryEntry; id: string; tile: boolean }) {
  return <span id={id} title={entry.line} className={`min-h-[18px] text-[13px] leading-[18px] text-muted-foreground ${tile && !tileNote(entry) ? "line-clamp-2 [overflow-wrap:anywhere]" : "block truncate"}`}>{entry.line}</span>
}

// A skill's own description is read when its row is drawn. The line stays empty until then, so no other words come and
// go in it. A skill with no description says where it is.
function SkillLine({ entry, id, tile }: { entry: Extract<LibraryEntry, { kind: "skills" }>; id: string; tile: boolean }) {
  const said = useDescription(entry.packId, entry.name, entry.record.relativePath, entry.record.skill.studioKey)
  return <Line entry={{ ...entry, line: said === undefined ? "" : said || entry.line }} id={id} tile={tile} />
}

const Item = React.memo(function Item({ entry, tile, details, selected, open, position, size, set, latestActions, labels }: ItemProps) {
  const id = React.useId()
  const testable = (entry.kind === "skills" && !entry.record.savedOnly) || entry.kind === "agents"
  const agents = entry.agents.map((agent) => ({ id: agent, display: labels[agent] ?? agent }))
  // Faded logos say off. A hook Packdeck only reads may well be running, as may a mod it cannot tell about.
  const faded = !entry.on && !(entry.kind === "hooks" && hookIsReadOnly(entry.record)) && !(entry.kind === "mods" && modState(entry.record) === "unknown")
  const tick = !canPick(entry) ? null : (
    <Checkbox
      checked={selected}
      aria-label={`Select ${entry.name}`}
      data-focus-key={`${PREFIX[entry.kind]}-select:${entry.key}`}
      onCheckedChange={() => set((s) => ({ selectedKeys: s.selectedKeys.includes(entry.key) ? s.selectedKeys.filter((key) => key !== entry.key) : [...s.selectedKeys, entry.key] }))}
      // The pointer can cross from the row to the box in the margin without leaving either.
      className={`z-10 size-[17px] before:absolute before:-inset-x-2 before:-inset-y-5 ${onRequest} group-data-picking/list:opacity-100 ${tile ? "absolute! top-3.5 right-3.5 before:-inset-2" : "absolute! top-[17px] -left-[21px] max-[900px]:-left-5"}`}
    />
  )
  const note = tile ? tileNote(entry) : ""
  const preview = tile && entry.kind === "hooks" ? (entry.record.kind === "http" ? entry.record.url : entry.record.command) : null
  const name = (
    <span className={`block min-w-0 flex-1 ${tile ? "w-full" : ""}`}>
      <button
        type="button"
        title={visible(preview || (entry.kind === "hooks" ? entry.record.name : entry.name))}
        aria-describedby={`${id}-line`}
        aria-expanded={open}
        data-focus-key={`${PREFIX[entry.kind]}-inspect:${entry.key}`}
        onClick={() => open ? latestActions.current.closeReader() : openEntry(latestActions.current, entry)}
        className={`block max-w-full cursor-pointer truncate text-left text-sm outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring ${entry.on ? "font-semibold" : "text-muted-foreground"} ${tile ? "pr-6" : ""}`}
      >
        {entry.name}
      </button>
      {entry.kind === "skills" && !entry.record.savedOnly ? <SkillLine entry={entry} id={`${id}-line`} tile={tile} /> : <Line entry={entry} id={`${id}-line`} tile={tile} />}
      {note ? <span title={entry.trouble?.why} className="block truncate text-[13px] leading-[18px] text-warning-foreground">{note}</span> : null}
      {preview ? <code className="mt-1 line-clamp-2 font-mono text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]">{withMarks(previewStart(preview))}</code> : null}
      {details ? <EntryFacts entry={entry} labels={labels} /> : null}
    </span>
  )
  const trouble = entry.trouble && !tile ? <StateWord tone="warn" title={entry.trouble.why} className="max-w-[30%]">{entry.trouble.text}</StateWord> : null
  const test = testable ? (
    <Button
      variant="outline"
      size="sm"
      aria-label={`Test ${entry.name} in terminal`}
      title={`Test ${entry.name} in terminal`}
      data-focus-key={`${PREFIX[entry.kind]}-terminal:${entry.key}`}
      data-testid={`${PREFIX[entry.kind]}-terminal:${entry.key}`}
      onClick={() => testEntry(latestActions.current, entry)}
      className={`${above} ${onRequest}`}
    >
      Test
    </Button>
  ) : null
  // The tile's open button covers the preview, so its own characters are copied from a button of their own.
  const said = entry.kind === "hooks" && entry.record.kind === "http" ? "address" : "command"
  const copy = preview ? (
    <Button
      variant="outline"
      size="sm"
      aria-label={`Copy the ${said} of ${entry.name}`}
      title={`Copy the ${said}`}
      data-focus-key={`hook-copy:${entry.key}`}
      onClick={() => void navigator.clipboard.writeText(preview).then(() => set({ notice: `Copied the ${said}.` }), (error: Error) => set({ error: error.message }))}
      className={`${above} h-8 rounded-lg px-3 text-[13px] font-[550] ${onRequest}`}
    >
      Copy
    </Button>
  ) : null
  const control = <EntryControl entry={entry} tile={tile} latestActions={latestActions} />
  const place = { [ITEM_ATTRIBUTE[entry.kind]]: entry.key, "data-item": entry.key, "aria-setsize": size, "aria-posinset": position }
  return tile ? (
    <div role="listitem" {...place} style={{ height: tileHeight(details, entry.kind) }}
      className={`group/item relative flex min-w-0 flex-col rounded-xl bg-muted p-3.5 ${open || selected ? "ring-2 ring-brand-border ring-inset" : "hover:ring-1 hover:ring-input hover:ring-inset"}`}>
      {tick}
      {name}
      <span className="flex min-h-8 min-w-0 items-center gap-2">
        <AgentStack agents={agents} off={faded} max={entry.control.type === "fixed" || (entry.control.type === "switch" && entry.control.locked) ? 3 : 4} className="mr-auto" />
        {test}{copy}{control}
      </span>
    </div>
  ) : (
    <div role="listitem" {...place}
      className={`group/item relative flex h-full items-center gap-3.5 rounded-lg px-2.5 transition-colors duration-120 max-[900px]:px-1.5 ${open || selected ? "bg-muted" : "hover:bg-muted hover:[--control:var(--background)]"}`}>
      {tick}
      {name}
      {trouble}{test}
      <AgentStack agents={agents} off={faded} max={4} className="w-[90px] justify-end @max-[520px]/list:hidden" />
      {control}
    </div>
  )
}, (a, b) => a.entry.signature === b.entry.signature && a.entry.key === b.entry.key && a.tile === b.tile && a.details === b.details && a.selected === b.selected && a.open === b.open &&
  a.position === b.position && a.size === b.size && a.set === b.set && a.latestActions === b.latestActions && a.labels === b.labels)

export function LibraryList({ kind, entries, groups, heading, tiles, resetKey, openKey, aim, onAimed }: {
  kind: LibraryKind
  entries: LibraryEntry[]
  groups: string[] | null
  heading: (packId: string, size: number, mods: ModRecord["mod"][]) => React.ReactNode
  tiles: boolean
  resetKey: string
  openKey?: string
  aim: string
  onAimed: () => void
}) {
  const { state, set, latestActions, labels, wantMany, generation } = usePanel()
  const details = state.showDetails
  const { columns, inner, count } = useLibraryColumns()
  const across = tiles ? columns : 1
  const lines = React.useMemo(() => libraryLines(entries, { groups, tiles, columns: across }), [entries, groups, tiles, across])
  const { ref, measure, shown, startOf, total, scrollTo } = useVisibleLines({ lines, details, columns: across, onMeasure: count, inner, resetKey, openKey })
  const selected = React.useMemo(() => new Set(state.selectedKeys), [state.selectedKeys])

  React.useLayoutEffect(() => {
    if (kind !== "skills") return
    wantMany(shown.flatMap((index) => {
      const line = lines[index]
      const drawn = !line || line.type === "group" ? [] : line.type === "row" ? [line.entry] : line.entries
      return drawn.flatMap((entry) => entry.kind === "skills" && !entry.record.savedOnly ? [{ pack: entry.packId, skill: entry.name, relativePath: entry.record.relativePath, studioKey: entry.record.skill.studioKey }] : [])
    }))
    return () => wantMany([])
  }, [kind, shown, lines, generation, wantMany])

  React.useLayoutEffect(() => {
    if (!aim || !scrollTo(`group:${aim}`)) return
    onAimed()
  }, [aim, scrollTo, onAimed])
  // The heading is drawn only once the list has scrolled to it, so the keyboard goes to it a drawing later.
  const aimed = React.useRef("")
  if (aim) aimed.current = aim
  React.useEffect(() => {
    if (!aimed.current) return
    const target = [...ref.current!.querySelectorAll<HTMLElement>("[data-pack-heading]")].find((node) => node.dataset.packHeading === aimed.current)
    if (!target) return
    aimed.current = ""
    target.focus({ preventScroll: true })
  })

  const size = entries.length + (groups ? lines.filter((line) => line.type === "group").length : 0)
  // Headings are items of the list as well, so each place counts the headings before it.
  const places = React.useMemo(() => {
    let place = 1
    return lines.map((line) => { const at = place; place += line.type === "tiles" ? line.entries.length : 1; return at })
  }, [lines])
  const item = (entry: LibraryEntry, position: number) => (
    <Item key={entry.key} entry={entry} tile={tiles} details={details} selected={selected.has(entry.key)} open={openKey === entry.key} position={position} size={size}
      set={set} latestActions={latestActions} labels={labels} />
  )
  return (
    <Busy.Provider value={state.busy}>
      <div ref={ref} onScroll={measure} data-picking={state.picking || selected.size ? "" : undefined}
        className="library-list group/list @container/list relative min-h-0 flex-1 overflow-auto [overflow-anchor:none] [scrollbar-gutter:stable]">
        <div className={`${COLUMN} pb-12`}>
          <div ref={inner} role="list" aria-label={typeLabel(kind)} className="relative" style={{ height: total }}>
            {shown.map((index) => {
              const line = lines[index]
              if (!line) return null
              const at = { top: startOf(index), height: (startOf(index + 1) || total) - startOf(index) }
              if (line.type === "group") {
                return <div key={line.key} role="listitem" aria-setsize={size} aria-posinset={places[index]} data-item={line.key} className="absolute inset-x-0" style={at}>{heading(line.packId, line.size, line.mods)}</div>
              }
              if (line.type === "row") return <div key={line.key} role="presentation" className="absolute -inset-x-2.5 max-[900px]:-inset-x-1.5" style={at}>{item(line.entry, places[index])}</div>
              return (
                <div key={line.key} role="presentation" className="absolute inset-x-0 grid items-start gap-3.5" style={{ ...at, gridTemplateColumns: `repeat(${across}, minmax(0, 1fr))` }}>
                  {line.entries.map((entry, column) => item(entry, places[index] + column))}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </Busy.Provider>
  )
}
