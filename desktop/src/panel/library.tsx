// Library: the packs, filtered and searched, beside the chosen pack's skills.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { LockIcon, PlusIcon, SearchIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"
import { Toggle } from "@/components/ui/toggle"

import { count, grokOnly, inProfile, installedPackInfo, packSearchHaystack, packTitle, request, type Pack, type Skill } from "./model"
import { useDescription, useKeepShown, usePanel, type Filter } from "./panel-state"
import { EmptyView, ListPane, Note, PackBadge, PanelSwitch, Row, Rows } from "./parts"

const FILTERS: Array<[Filter, string]> = [["all", "All"], ["github", "GitHub"], ["installed", "Installed"], ["overrides", "Overrides"]]

export function Library() {
  const { state, set, packs, installed, packFor, enabled, actions } = usePanel()
  const packSwitchInfo = (p: Pack) => {
    if (p.id.startsWith("installed:")) {
      const items = installed.filter((item) => item.packId === p.id)
      if (items.length > 0) {
        const toggleable = items.filter((item) => !item.system && item.states.some((s) => s.canToggle))
        const onCount = toggleable.filter((item) => item.states.some((s) => s.status === "on" || s.status === "custom-external")).length
        const systemCount = items.filter((item) => item.system).length
        const total = toggleable.length
        return {
          total,
          onCount,
          systemCount,
          checked: onCount > 0,
          statusText: total === 0 ? (systemCount ? `${systemCount} system kept on` : "Read-only") : onCount === 0 ? "Off" : `${onCount}/${total} on`,
        }
      }
    }
    if (p.libraryOnly) return { total: 0, onCount: 0, systemCount: 0, checked: false, statusText: "Library-only" }
    const toggleable = p.skills.filter((s) => !s.system)
    const onCount = toggleable.filter((s) => enabled(p.id, s.name)).length
    const total = toggleable.length
    return {
      total,
      onCount,
      systemCount: p.skills.length - total,
      checked: onCount > 0,
      statusText: total === 0 ? "Empty" : onCount === 0 ? "Off" : `${onCount}/${total} on`,
    }
  }
  const anyPackOn = packs.some((p) => packSwitchInfo(p).onCount > 0)
  const query = state.search.toLowerCase().trim()
  const shown: Array<{ pack: Pack; skills: Skill[] }> = []
  for (const p of packs) {
    const isInstalled = p.id.startsWith("installed:"), github = Boolean(p.commit)
    if ((state.filter === "installed" && !isInstalled) || (state.filter === "github" && !github)) continue
    const packHay = packSearchHaystack(p)
    const packMatch = !query || packHay.includes(query)
    const matches = p.skills.filter((s) => (state.filter !== "overrides" || !enabled(p.id, s.name)) && (packMatch || s.name.toLowerCase().includes(query)))
    if ((state.filter === "overrides" && !matches.length) || (query && !packMatch && !matches.length)) continue
    shown.push({ pack: p, skills: query || state.filter === "overrides" ? matches : p.skills })
  }
  const selected = shown.find((x) => x.pack.id === state.pack) ?? shown[0]
  useKeepShown("pack", selected?.pack.id, Boolean(packFor(state.pack)))
  if (!packs.length) return <EmptyView kind="library" />
  const head = (
    <>
      <InputGroup className="h-8">
        <InputGroupAddon><SearchIcon /></InputGroupAddon>
        <InputGroupInput id="input-search" type="search" className="text-[12.5px]" placeholder="Search packs and skills" aria-label="Search packs and skills" value={state.search} onChange={(e) => set({ search: e.target.value })} />
      </InputGroup>
      {/* Each filter is its own Tab stop, as in SCR-290's panel; a toggle group would make them one stop with arrow keys. */}
      <div className="flex flex-wrap items-center gap-1">
        <div role="group" aria-label="Show" className="flex flex-wrap items-center gap-1">
          {FILTERS.map(([value, name]) => (
            <Toggle key={value} variant="outline" size="sm" pressed={state.filter === value} onPressedChange={(pressed) => { if (pressed) set({ filter: value as Filter }) }} data-focus-key={`filter:${value}`} disabled={state.busy} className="h-6 rounded-full px-2.5 text-[11.5px] aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground">{name}</Toggle>
          ))}
        </div>
        <Button variant="outline" size="sm" data-focus-key="library-all-off" disabled={state.busy || !anyPackOn} onClick={actions.allPacksOff} className="ml-auto h-6 px-2 text-[11.5px]">All off</Button>
      </div>
    </>
  )
  return (
    <>
      <ListPane head={head}>
        {shown.length ? (
          <Rows label="Packs" shows={`library\n${shown.map((x) => `${x.pack.id}:${x.skills.length}`).join(" ")}`}>
            {shown.map(({ pack: q }) => {
              const info = installedPackInfo(q)
              const sw = packSwitchInfo(q)
              const title = packTitle(q)
              return (
                <Row
                  key={q.id}
                  selected={q.id === selected?.pack.id}
                  title={title}
                  icon={q.id.startsWith("installed:") ? <HarnessIcon packId={q.id} className="size-4 text-muted-foreground" /> : undefined}
                  sub={info ? `${count(q.skills.length, "skill")} · ${info.compactPath}` : `${q.author} · ${count(q.skills.length, "skill")}`}
                  focusKey={`pack:${q.id}`}
                  disabled={state.busy}
                  onSelect={() => set({ pack: q.id, confirmPack: "" })}
                >
                  <PackBadge pack={q} />
                  {sw.total > 0 ? (
                    <PanelSwitch checked={sw.checked} label={`Switch ${title}`} disabled={state.busy} onChange={() => actions.togglePack(q.id, !sw.checked)} />
                  ) : null}
                </Row>
              )
            })}
          </Rows>
        ) : (
          <div className="rows flex-1 p-1.5"><Note>No packs or skills match this filter.</Note></div>
        )}
      </ListPane>
      <div key={`library\n${selected?.pack.id ?? ""}`} className="detail flex min-w-0 flex-1 flex-col gap-4 overflow-auto px-5 pt-4 pb-5 *:shrink-0">
        {selected ? <PackDetail pack={selected.pack} skills={selected.skills} switchInfo={packSwitchInfo(selected.pack)} /> : null}
      </div>
    </>
  )
}

function PackDetail({ pack: p, skills, switchInfo }: {
  pack: Pack
  skills: Skill[]
  switchInfo: { total: number; onCount: number; systemCount: number; checked: boolean; statusText: string }
}) {
  const { state, set, run, profiles, target, memberSkills, enabled, want, generation, actions } = usePanel()
  const busy = state.busy
  // Only the rows on screen are read; another pack, search or view replaces the list, and Refresh, Scan or Add
  // reads them afresh.
  const names = p.libraryOnly ? "" : skills.map((s) => s.name).join("\n")
  React.useLayoutEffect(() => {
    want(p.id, names ? names.split("\n") : [])
    return () => want(p.id, [])
  }, [p.id, names, generation, want])
  const lock = profiles.find((profile) => profile.members.some((m) => m.packId === p.id))
  const switched = state.data?.switches.some((s) => s.packId === p.id)
  let add: React.ReactNode
  if (grokOnly(p)) add = <Note><LockIcon />Grok Build profiles and settings stay untouched. Skills toggle via lossless folder quarantine.</Note>
  else if (p.libraryOnly) add = <Note>This pack is available in the library only.</Note>
  else if (target) {
    const whole = target.members.some((m) => m.packId === p.id && !m.skillName)
    add = (
      <Note brand>
        <span>Add to</span>
        <NativeSelect size="sm" className="max-w-full min-w-0" aria-label="Profile to add to" value={target.name} onChange={(e) => set({ target: e.target.value })}>
          {profiles.map((q) => <NativeSelectOption key={q.name} value={q.name}>{q.name}</NativeSelectOption>)}
        </NativeSelect>
        <span className="flex-1" />
        <Button variant="outline" size="sm" aria-label={whole ? `Whole pack added to ${target.name}` : `Add whole pack to ${target.name}`} data-focus-key={`pack-add:${p.id}`} disabled={busy || whole} onClick={() => actions.addMember(p.id)}>
          <PlusIcon data-icon="inline-start" />{whole ? "Whole pack added" : "Whole pack"}
        </Button>
      </Note>
    )
  } else {
    add = (
      <Note>
        Create a profile to add skills from this pack.
        <Button variant="outline" size="sm" disabled={busy} onClick={actions.startCreate}><PlusIcon data-icon="inline-start" />New profile</Button>
      </Note>
    )
  }
  const info = installedPackInfo(p)
  const title = packTitle(p)
  return (
    <>
      <div className="detail-head flex items-start gap-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            {p.id.startsWith("installed:") ? <HarnessIcon packId={p.id} className="size-5 text-foreground" /> : null}
            <h2 className="text-[17px] font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h2>
          </div>
          <div className="sub text-xs text-muted-foreground [overflow-wrap:anywhere]" title={p.source}>
            {info ? `${info.compactPath}${switchInfo.systemCount ? ` · ${switchInfo.systemCount} system kept on` : ""}` : `${p.author} · ${p.source}`}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <PackBadge pack={p} />
          <Badge variant={switchInfo.checked ? "success" : "secondary"}>{switchInfo.statusText}</Badge>
          {switchInfo.total > 0 ? (
            <PanelSwitch checked={switchInfo.checked} label={`Switch ${title}`} disabled={busy} onChange={() => actions.togglePack(p.id, !switchInfo.checked)} />
          ) : null}
        </div>
      </div>
      {add}
      {!p.libraryOnly && skills.length ? (
        <Card size="sm" className="py-0">
          <Table>
            <TableBody>
              {skills.map((s) => {
                const inside = inProfile(target, p.id, s.name)
                const taken = !inside && target && memberSkills(target).some((x) => x.name === s.name)
                return (
                  <TableRow key={`${s.packId}:${s.relativePath ?? s.name}`} className="hover:bg-transparent">
                    <TableCell className="px-3 whitespace-normal">
                      <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" data-focus-key={`library-reader:${p.id}:${s.name}`} disabled={busy} onClick={() => actions.openReader(p.id, s.name)}>{s.name}</Button>
                      {s.system ? <Badge variant="secondary" className="ml-1.5">system</Badge> : null}
                      {enabled(p.id, s.name) ? null : <Badge variant="secondary" className="ml-1.5">off</Badge>}
                      <SkillDescription pack={p.id} skill={s.name} />
                    </TableCell>
                    <TableCell className="w-px px-3 text-right">
                      {grokOnly(p) || !target ? null : inside ? (
                        <Badge variant="success" className="h-auto w-max max-w-40 text-left whitespace-normal [overflow-wrap:anywhere]">{`In ${target.name}`}</Badge>
                      ) : taken ? (
                        <Badge variant="warning" title="This profile already holds a skill with this name">Name taken</Badge>
                      ) : (
                        <Button variant="outline" size="xs" aria-label={`Add ${s.name} to ${target.name}`} data-focus-key={`skill-add:${p.id}:${s.name}`} disabled={busy} onClick={() => actions.addMember(p.id, s.name)}>
                          <PlusIcon data-icon="inline-start" />Add
                        </Button>
                      )}
                    </TableCell>
                    <TableCell className="w-px px-3 text-right">
                      <PanelSwitch checked={enabled(p.id, s.name)} label={`Switch ${s.name}`} disabled={busy} onChange={() => actions.toggleSkill(p.id, s.name, s.relativePath)} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Card>
      ) : null}
      {state.confirmPack === p.id ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 text-destructive-foreground [overflow-wrap:anywhere]">{`Remove ${p.id} from the library? Its source files stay.`}</span>
          <Button variant="destructive" size="sm" disabled={busy} onClick={() => void run(async () => { await request("packdeck.pack.remove", { pack: p.id }); set({ confirmPack: "", pack: "" }) })}>Confirm remove</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => set({ confirmPack: "" })}>Cancel</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{lock ? `In ${lock.name}. Remove it from the profile first.` : switched ? "Has a skill switch. Restore settings first." : p.source}</span>
          <Button variant="destructive" size="sm" data-focus-key={`pack-remove:${p.id}`} disabled={busy || Boolean(lock || switched)} onClick={() => set({ confirmPack: p.id })}>Remove pack</Button>
        </div>
      )}
    </>
  )
}

function SkillDescription({ pack, skill }: { pack: string; skill: string }) {
  const description = useDescription(pack, skill)
  return description ? <div className="sub text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</div> : null
}
