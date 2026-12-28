// The bar under the Library's list while things are picked: one action for all of them. It sits below the rows, so
// picking the first one moves none of them.
import * as React from "react"
import { Popover } from "@base-ui/react/popover"

import { LockIcon, TagIcon, TriangleAlertIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"

import { COLUMN, MENU, MENU_ITEM, SMALL, useMenuFocus } from "./home-parts"
import { canAddAgentToProfile, canAddCommandToProfile, canAddHookToProfile, canAddMcpToProfile, firstToggleableAgentHarness, selectBatchHookTargets, switchesSharedFolder } from "./hub-shared"
import type { LibraryEntry, LibraryKind } from "./library-model"
import { agentList, count, grokOnly, keptInPlace, restorable, type HarnessId, type Profile, type ProfileMemberKind } from "./model"
import { NOT_PICKING, usePanel, type Panel } from "./panel-state"
import type { Holder } from "./skill-switches"

type Note = { text: string; quiet?: boolean; locked?: boolean }
type Member = { packId: string; skillName?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }
// everyAgent: switching for the one agent chosen in the filters would move a folder other agents read as well.
type Batch = { on: (() => void) | null; off: (() => void) | null; notes: Note[]; everyAgent?: boolean; members: (profile: Profile) => Member[] }
type Picked<K extends LibraryKind> = Array<Extract<LibraryEntry, { kind: K }>["record"]>

function skillBatch(items: Picked<"skills">, all: LibraryEntry[], selected: Set<string>, only: HarnessId | undefined, { state, actions, enabled }: Panel): Batch {
  const installedItems = items
    .filter((item) => item.installed && !item.system && item.states.some((s) => s.canToggle && (!only || s.harness === only)))
  const target = (item: Picked<"skills">[number]) => ({ packId: item.packId, relativePath: item.installed!.relativePath, name: item.name, ...(only ? { harness: only } : {}) })
  const installedTargets = installedItems.map(target)
  // A folder no found agent reads that Packdeck moved can only be put back, which Turn on does for every agent at once.
  const restoreTargets = only ? [] : items.filter((item) => item.installed && !item.system && restorable(item)).map(target)
  // Nothing switches these; they are sent along so the report names each one it left out. A skill that a linked or closed
  // folder or a link to another skill keeps in place is named by Turn off alone, since Turn on moves nothing.
  const leftOutTargets = items
    .filter((item) => item.installed && !item.system && !installedItems.includes(item) &&
      (keptInPlace(item.installed, only) || (item.installed.unreadable && item.states.some((s) => !only || s.harness === only)))).map(target)
  const libraryItems = items.filter((item) => !item.installed && !item.pack.libraryOnly && !item.system && (!only || item.harnesses.includes(only)))
  const switchable = state.data?.batchLibrarySwitch !== "off" ? libraryItems : []
  const libraryTargets = switchable.map((item) => ({ name: item.name, packId: item.packId, ...(only ? { harness: only } : {}) }))
  // A library target names a skill, not a folder, so it also switches the copies of that name in its pack that are not
  // selected, or not shown.
  const targetedNames = new Set(libraryTargets.map((item) => JSON.stringify([item.packId, item.name])))
  const otherCopies = targetedNames.size
    ? all.filter((entry) => entry.kind === "skills" && !entry.record.installed && !selected.has(entry.key) && targetedNames.has(JSON.stringify([entry.packId, entry.name]))).length
    : 0
  // Claude and Grok switch by skill name and Antigravity by folder name, so a target also reaches other skills, and
  // another skill's saved switch, or Grok's own settings, keep a target off for them after Turn on. The reach counted is
  // Turn on's, which holds Turn off's: a Grok entry Packdeck wrote comes out on Turn on only.
  const agents = only ? [only] : enabled.agents
  const reached = new Set<string>(), reachedAgents = new Set<HarnessId>(), heldAgents = new Set<HarnessId>()
  const heldBy = new Set<"switch" | "settings">()
  // Turn on takes out every saved switch of a library skill it targets, and an installed folder's switches for each agent
  // it switches that were saved for that folder's path or for none (matchesOp in src/engine.ts), so only a switch it
  // leaves holds a target off after it.
  const clears = (holder: Holder, agent: HarnessId) =>
    targetedNames.has(JSON.stringify([holder.packId, holder.name])) ||
    installedItems.some((item) => item.packId === holder.packId && item.name === holder.name &&
      (!holder.path || holder.path === item.installed!.relativePath) &&
      item.states.some((s) => s.harness === agent && s.canToggle && (!only || s.harness === only)))
  const folders = new Set(installedItems.map((item) => JSON.stringify([item.packId, item.installed!.relativePath])))
  let heldOff = 0
  for (const item of switchable) {
    for (const where of enabled.reach(item.packId, item.name, agents, true, (packId, path) => folders.has(JSON.stringify([packId, path])))) {
      if (targetedNames.has(JSON.stringify([where.packId, where.name]))) continue
      for (const copy of where.copies) reached.add(JSON.stringify([where.packId, where.name, copy]))
      for (const agent of where.agents) reachedAgents.add(agent)
    }
    const holding = enabled.offElsewhere(item.packId, item.name, item.relativePath, clears)
      .flatMap((where) => where.agents).filter((agent) => agents.includes(agent))
    const settings: HarnessId[] = agents.includes("grok") && enabled.grokSettingsOff(item.packId, item.name) === "off-external" ? ["grok"] : []
    if (holding.length) heldBy.add("switch")
    if (settings.length) heldBy.add("settings")
    if (holding.length || settings.length) heldOff++
    for (const agent of [...holding, ...settings]) heldAgents.add(agent)
  }
  const heldReason = heldBy.size === 2 ? "a switch saved for another skill, or ~/.grok/config.toml, keep"
    : heldBy.has("switch") ? "a switch saved for another skill keeps" : "entries in ~/.grok/config.toml keep"
  const shared = only ? items.filter((item) => item.installed && !item.system && item.states.some((s) => s.harness === only && s.canToggle && switchesSharedFolder(s))).length : 0
  const skipped = libraryItems.length - switchable.length
  const named = (set: Set<HarnessId>) => agentList(enabled.agents.filter((agent) => set.has(agent)))
  const notes: Note[] = []
  if (shared) notes.push({ text: `${count(shared, "selected skill")} ${shared === 1 ? "is" : "are"} in a shared folder: switching moves the folder for every agent that reads it.` })
  if (otherCopies) notes.push({ text: `Also switches ${otherCopies === 1 ? "1 copy" : `${otherCopies} copies`} not selected: library skills switch every copy with their name in their pack.` })
  if (reached.size) notes.push({ text: `Also switches ${count(reached.size, "other skill")} for ${named(reachedAgents)}, which switch by skill name or folder.` })
  if (heldOff) notes.push({ text: `${count(heldOff, "selected skill")} ${heldOff === 1 ? "stays" : "stay"} off for ${named(heldAgents)} after Turn on: ${heldReason} ${heldOff === 1 ? "it" : "them"} off.` })
  if (skipped > 0) notes.push({ quiet: true, text: `${count(skipped, "library skill")} skipped. Allow this in Settings, Batch switch library skills.` })
  const some = installedTargets.length > 0 || libraryTargets.length > 0
  return {
    on: some || restoreTargets.length ? () => actions.toggleSkillsBatch([...installedTargets, ...restoreTargets], leftOutTargets, libraryTargets, true) : null,
    off: some ? () => actions.toggleSkillsBatch(installedTargets, leftOutTargets, libraryTargets, false) : null,
    notes,
    everyAgent: shared > 0,
    members: () => items.filter((item) => !grokOnly(item.pack) && !item.pack.libraryOnly && !item.system)
      .map((item) => ({ packId: item.packId, skillName: item.name, ...(item.relativePath ? { relativePath: item.relativePath } : {}) })),
  }
}

const member = (kind: ProfileMemberKind, record: { packId: string; id: string; name: string }): Member => ({ packId: record.packId, kind, memberId: record.id, memberName: record.name })
const bySwitch = <T,>(targets: T[], send: (targets: Array<T & { enabled: boolean }>, on: boolean) => void) => {
  const go = (on: boolean) => targets.length ? () => send(targets.map((target) => ({ ...target, enabled: on })), on) : null
  return { on: go(true), off: go(false) }
}

// A part of a pack that runs code is never switched here: each one waits for its own yes, given in its own panel where
// the exact file is shown.
function batchOf(kind: LibraryKind, picked: LibraryEntry[], all: LibraryEntry[], selected: Set<string>, only: HarnessId | undefined, panel: Panel): Batch {
  const { actions } = panel
  const records = <K extends LibraryKind>(_: K) => picked.map((entry) => entry.record) as Picked<K>
  const own = (n: number, one: string, many: string): Note[] => n ? [{ text: `${count(n, one, many)} skipped: open each one to read its file and allow it.` }] : []
  if (kind === "skills") return skillBatch(records(kind), all, selected, only, panel)
  if (kind === "hooks") {
    const hooks = records(kind)
    const on = selectBatchHookTargets(hooks, true, only), off = selectBatchHookTargets(hooks, false, only)
    return {
      on: on.targets.length ? () => actions.toggleHooksBatch(on.targets, true, only) : null,
      off: off.targets.length ? () => actions.toggleHooksBatch(off.targets, false, only) : null,
      notes: [...own(on.skippedLibrary, "hook from a pack", "hooks from packs"), ...(on.skippedEnforced ? [{ locked: true, text: `${count(on.skippedEnforced, "hook")} enforced by a policy: only the policy switches ${on.skippedEnforced === 1 ? "it" : "them"}.` }] : [])],
      members: () => hooks.filter(canAddHookToProfile).map((hook) => member("hook", hook)),
    }
  }
  if (kind === "agents") {
    const agents = records(kind)
    const fromPacks = agents.filter((agent) => agent.sourceKind === "library").length
    return {
      ...bySwitch(agents.filter((agent) => firstToggleableAgentHarness(agent, only))
        .map((agent) => ({ id: agent.id, ...(only ? { harness: only } : {}) })), actions.toggleAgentsBatch),
      notes: fromPacks ? [{ quiet: true, text: `${count(fromPacks, "subagent from a pack", "subagents from packs")} go on and off with their profile.` }] : [],
      members: () => agents.filter(canAddAgentToProfile).map((agent) => member("agent", agent)),
    }
  }
  const free = picked.filter((entry) => entry.control.type === "switch" && !entry.control.locked && (!only || entry.record.harnesses.includes(only))).map((entry) => ({ id: entry.key }))
  if (kind === "mcp") {
    const servers = records(kind)
    return {
      ...bySwitch(free, actions.toggleMcpBatch),
      notes: own(servers.filter((server) => server.sourceKind === "library").length, "tool server from a pack", "tool servers from packs"),
      members: (profile) => servers.filter((server) => canAddMcpToProfile(server, profile)).map((server) => member("mcp", server)),
    }
  }
  const commands = records("commands")
  const fromPacks = commands.filter((command) => command.sourceKind === "library").length
  return {
    ...bySwitch(free, actions.toggleCommandsBatch),
    notes: fromPacks ? [{ quiet: true, text: `${count(fromPacks, "command from a pack", "commands from packs")} go on and off with their profile.` }] : [],
    members: (profile) => commands.filter((command) => canAddCommandToProfile(command, profile)).map((command) => member("command", command)),
  }
}

export function SelectionBar({ kind, entries, shown }: { kind: LibraryKind; entries: LibraryEntry[]; shown: LibraryEntry[] }) {
  const panel = usePanel()
  const menu = useMenuFocus()
  const { state, set, profiles, profilesError, actions, labels } = panel
  const { busy, selectedKeys, filters: { agent } } = state
  const bar = React.useRef<HTMLElement>(null)
  // The messages at the bottom of the window stand above this bar instead of over its buttons.
  React.useLayoutEffect(() => {
    const root = document.documentElement
    const place = () => root.style.setProperty("--bottom-bar", `${bar.current?.offsetHeight ?? 0}px`)
    place()
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place)
    if (bar.current) observer?.observe(bar.current)
    return () => { observer?.disconnect(); root.style.removeProperty("--bottom-bar") }
  }, [])

  const selected = new Set(selectedKeys)
  const picked = entries.filter((entry) => selected.has(entry.key))
  const hidden = picked.length - shown.filter((entry) => selected.has(entry.key)).length
  const only = agent === "all" ? undefined : agent as HarnessId
  const batch = batchOf(kind, picked, entries, selected, only, panel)
  const goal = profiles.find((profile) => profile.name === state.addTo)
  const add = (profile: Profile) => actions.addManyMembers(profile.name, batch.members(profile))
  const done = () => {
    set(NOT_PICKING)
    document.querySelector<HTMLElement>("#library-view")?.focus()
  }
  return (
    <section ref={bar} aria-label="Batch actions" className="batch-toolbar max-h-[33%] shrink-0 overflow-y-auto bg-muted [--control:var(--background)] [scrollbar-gutter:stable]">
      <div className={`${COLUMN} py-3`}>
        {batch.notes.length ? (
          <ul className="mb-2.5 grid list-none gap-1 p-0 text-[13px]">
            {batch.notes.map((note) => (
              <li key={note.text} className={`flex items-start gap-1.5 ${note.quiet ? "text-muted-foreground" : "text-warning-foreground"}`}>
                {note.quiet ? null : note.locked ? <LockIcon className="mt-0.5 size-3.5 shrink-0" /> : <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />}{note.text}
              </li>
            ))}
          </ul>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span role="status" className="mr-1 text-sm font-semibold">{`${picked.length} selected`}{hidden ? <span className="font-normal text-muted-foreground">{` (including ${hidden} hidden)`}</span> : null}</span>
            <Button variant="ghost" className={`${SMALL} px-2`} disabled={!shown.length} title="Select what the list shows now, and nothing else" onClick={() => set({ selectedKeys: shown.map((entry) => entry.key) })}>Select shown</Button>
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
            {only && !batch.everyAgent ? <span className="text-[13px] text-muted-foreground">{`${labels[only] ?? only} only`}</span> : null}
            <Button variant="outline" className={SMALL} disabled={busy || !batch.on} onClick={() => batch.on?.()}>Turn on</Button>
            <Button variant="outline" className={SMALL} disabled={busy || !batch.off} onClick={() => batch.off?.()}>Turn off</Button>
            <TagPicked disabled={busy || !picked.length} onAdd={(add) => actions.batchTags(picked.map((entry) => entry.tagKey), { add })} />
            {goal ? (
              <>
                <Button variant="outline" className={SMALL} data-focus-key="view-profile" onClick={() => actions.openProfile(goal.name)}><span className="max-w-40 truncate">{`Open ${goal.name}`}</span></Button>
                <Button variant="brand" className={SMALL} disabled={busy || !batch.members(goal).length} onClick={() => add(goal)}><span className="max-w-40 truncate">{`Add to ${goal.name}`}</span></Button>
              </>
            ) : (
              <DropdownMenu onOpenChange={menu.onOpenChange}>
                <DropdownMenuTrigger ref={menu.trigger} render={<Button variant="outline" className={SMALL} disabled={busy || !picked.length} />}>Add to profile</DropdownMenuTrigger>
                <DropdownMenuContent align="end" finalFocus={menu.finalFocus} className={MENU}>
                  {profiles.map((profile) => <DropdownMenuItem key={profile.name} className={MENU_ITEM} disabled={!batch.members(profile).length} onClick={() => add(profile)}><span className="truncate">{profile.name}</span></DropdownMenuItem>)}
                  {profilesError ? <DropdownMenuItem className={MENU_ITEM} disabled>Your profiles could not be read</DropdownMenuItem>
                    : profiles.length ? null : <DropdownMenuItem className={MENU_ITEM} onClick={actions.startCreate}>New profile</DropdownMenuItem>}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button variant="ghost" className={`${SMALL} px-2`} onClick={done}>Done</Button>
          </div>
        </div>
      </div>
    </section>
  )
}

function TagPicked({ disabled, onAdd }: { disabled: boolean; onAdd: (tags: string[]) => void }) {
  const [open, setOpen] = React.useState(false)
  const [text, setText] = React.useState("")
  const tags = text.split(",").map((tag) => tag.trim()).filter(Boolean)
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger render={<Button variant="outline" className={SMALL} disabled={disabled} />}><TagIcon data-icon="inline-start" />Tag</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} side="top" align="end" className="z-50">
          <Popover.Popup aria-label="Tag what is selected" className="w-64 max-w-[calc(100vw-2rem)] rounded-xl bg-popover p-3 text-popover-foreground shadow-md ring-1 ring-foreground/10">
            <form className="flex gap-2" onSubmit={(event) => {
              event.preventDefault()
              if (disabled || !tags.length) return
              onAdd(tags)
              setText("")
              setOpen(false)
            }}>
              <Input aria-label="Batch tag" placeholder="Tags, with commas between" className="h-[30px] min-w-0 flex-1 text-[13px]" value={text} onChange={(event) => setText(event.target.value)} />
              <Button type="submit" variant="outline" className={SMALL} disabled={disabled || !tags.length}>Add tag</Button>
            </form>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
