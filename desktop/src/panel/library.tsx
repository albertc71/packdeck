// Library: the packs, filtered and searched, beside the chosen pack's skills.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { LockIcon, PlusIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { installedOn, isUpdatablePack, lockReasons, omissionLabel, omissionReason, profileActivity } from "./hub-shared"
import { agentName } from "../../../src/harness-registry"
import { agentList, count, grokOnly, inProfile, installedPackInfo, isWholePackMember, keptWhy, NO_READER_NOTE, packSearchHaystack, packSwitchState, packTitle, readerless, request, skillIn, switchedCopies, type Pack, type Skill } from "./model"
import { useDescription, useKeepShown, usePanel, type Filter } from "./panel-state"
import { EmptyView, ListPane, Note, PackBadge, PanelSwitch, Row, Rows, SharedSwitchBadge, switchLabel } from "./parts"
import { ClearFilters, FilterSelect } from "./skill-filters"
import { ContentsSummary } from "./contents-summary"

export function Library() {
  const { state, set, packs, installed, profiles, profilesError, packFor, enabled, actions } = usePanel()
  // With no agent found there is no agent to be off for, so a library skill counts by its saved switch, which its main
  // switch shows. With every agent switched off in Plugins no switch is saved, and an installed folder saves none.
  const hasOverride = React.useCallback((pack: string, skill: Skill) => enabled.agents.length
    ? enabled.agents.some((agent) => !enabled(pack, skill.name, agent, skill.relativePath))
    : enabled.active.length > 0 && !pack.startsWith("installed:") && !enabled(pack, skill.name, undefined, skill.relativePath), [enabled])
  const counts = React.useMemo(() => ({
    github: packs.filter((p) => p.commit).length,
    installed: packs.filter((p) => p.id.startsWith("installed:")).length,
    overrides: packs.filter((p) => p.skills.some((skill) => hasOverride(p.id, skill))).length,
  }), [packs, hasOverride])
  const query = state.search.toLowerCase().trim()
  const shown: Array<{ pack: Pack; skills: Skill[] }> = []
  for (const p of packs) {
    const isInstalled = p.id.startsWith("installed:"), github = Boolean(p.commit)
    if ((state.filter === "installed" && !isInstalled) || (state.filter === "github" && !github)) continue
    const packHay = packSearchHaystack(p)
    const packMatch = !query || packHay.includes(query)
    const matches = p.skills.filter((s) => (state.filter !== "overrides" || hasOverride(p.id, s)) && (packMatch || s.name.toLowerCase().includes(query)))
    if ((state.filter === "overrides" && !matches.length) || (query && !packMatch && !matches.length)) continue
    shown.push({ pack: p, skills: query || state.filter === "overrides" ? matches : p.skills })
  }
  const selected = shown.find((x) => x.pack.id === state.pack) ?? shown[0]
  useKeepShown("pack", selected?.pack.id, Boolean(packFor(state.pack)))
  if (!packs.length) return <EmptyView />
  const active = Boolean(state.search || state.filter !== "all")
  const clear = () => set({ search: "", filter: "all" })
  const head = (
    <div className="flex flex-wrap items-center justify-between gap-1">
      <FilterSelect<Filter>
        label="Filter packs"
        focusKey="filter"
        value={state.filter}
        options={[["all", "All packs"], ["github", "GitHub", counts.github], ["installed", "Installed", counts.installed], ["overrides", "Overrides", counts.overrides]]}
        onChange={(filter) => set({ filter })}
      />
      <span role="status" className="text-xs text-muted-foreground tabular-nums">
        {active ? `${shown.length} of ` : ""}{count(packs.length, "pack")}
      </span>
      {active && shown.length > 0 ? <ClearFilters onClear={clear} /> : null}
    </div>
  )
  return (
    <>
      <ListPane head={head}>
        {shown.length ? (
          <Rows label="Packs" shows={`library\n${shown.map((x) => `${x.pack.id}:${x.skills.length}`).join(" ")}`}>
            {shown.map(({ pack: q }) => {
              const info = installedPackInfo(q)
              const sw = packSwitchState(q, installed, enabled, profiles)
              const title = packTitle(q)
              return (
                <Row
                  key={q.id}
                  selected={q.id === selected?.pack.id}
                  title={title}
                  icon={q.id.startsWith("installed:") ? <HarnessIcon packId={q.id} className="size-4 text-muted-foreground" /> : undefined}
                  sub={info ? `${count(q.skills.length, "skill")} · ${info.compactPath}` : `${q.author} · ${count(q.skills.length, "skill")}`}
                  focusKey={`pack:${q.id}`}
                  onSelect={() => set({ pack: q.id, confirmPack: "" })}
                >
                  {sw.total > 0 ? (
                    <PanelSwitch checked={sw.checked} allowedOnly={!q.id.startsWith("installed:") && sw.checked && sw.activeCount === 0} profilesUnread={Boolean(profilesError)} label={`Switch ${title}`} disabled={state.busy} onChange={() => actions.togglePack(q.id, !sw.checked)} />
                  ) : null}
                </Row>
              )
            })}
          </Rows>
        ) : (
          <div className="rows flex flex-col items-start gap-2 p-3 text-xs">
            No packs or skills match your search or filters.
            <ClearFilters onClear={clear} />
          </div>
        )}
      </ListPane>
      <div key={`library\n${selected?.pack.id ?? ""}`} className="detail flex min-w-0 flex-1 flex-col gap-3 overflow-auto px-4 py-3 max-[680px]:px-2 *:shrink-0">
        {selected ? <PackDetail pack={selected.pack} skills={selected.skills} switchInfo={packSwitchState(selected.pack, installed, enabled, profiles)} /> : null}
      </div>
    </>
  )
}

function PackDetail({ pack: p, skills, switchInfo }: {
  pack: Pack
  skills: Skill[]
  switchInfo: ReturnType<typeof packSwitchState>
}) {
  const { state, set, run, labels, profiles, profilesError, target, memberSkills, enabled, installed, wantMany, generation, actions, hooks, subagents, mcpServers, commands, parts, partsError } = usePanel()
  const busy = state.busy
  // Only the rows on screen are read; another pack, search or view replaces the list, and Refresh, Scan or Add
  // reads them afresh.
  React.useLayoutEffect(() => {
    wantMany(p.libraryOnly ? [] : skills.map((s) => ({ pack: p.id, skill: s.name, relativePath: s.relativePath, studioKey: s.studioKey })))
    return () => wantMany([])
  }, [p.id, p.libraryOnly, skills, generation, wantMany])
  const memberNames = new Set(target ? memberSkills(target).map((s) => s.name) : [])
  const holders = profiles.filter((profile) => profile.members.some((m) => m.packId === p.id))
  const switched = state.data?.switches.some((s) => s.packId === p.id && !p.disabledOnSave?.includes(s.name))
  const activePack = switchInfo.activeCount > 0
  let add: React.ReactNode
  if (grokOnly(p)) add = <Note><LockIcon />{`These skills are in ~/.grok/skills. Switch them here; Packdeck turns them off in ~/.grok/config.toml and moves the folder of any that ${agentName("cursor")} reads too.`}</Note>
  else if (p.libraryOnly) add = <Note>This pack is available in the library only.</Note>
  else if (target) {
    const whole = target.members.some((m) => isWholePackMember(m) && m.packId === p.id)
    add = (
      <Note brand>
        <span className="font-medium">Add to</span>
        <NativeSelect size="sm" className="min-w-20 max-w-full flex-1 [&_select]:truncate [&_select]:bg-background [&_select]:text-[13px]" title={target.name} aria-label="Profile to add to" value={target.name} onChange={(e) => set({ target: e.target.value })}>
          {profiles.map((q) => <NativeSelectOption key={q.name} value={q.name}>{q.name}</NativeSelectOption>)}
        </NativeSelect>
        <Button variant="ghost" size="sm" data-focus-key="view-profile"
          onClick={() => set({ view: "profiles", profileOpen: target.name, selected: target.name, create: false, confirmPack: "" })}>
          View profile
        </Button>
        <Button variant={whole ? "outline" : "brand"} size="sm" aria-label={whole ? `Whole pack added to ${target.name}` : `Add whole pack to ${target.name}`} data-focus-key={`pack-add:${p.id}`} disabled={busy || whole} onClick={() => actions.addMember(p.id)}>
          {whole ? "Whole pack added" : <><PlusIcon data-icon="inline-start" />Add whole pack</>}
        </Button>
      </Note>
    )
  } else if (profilesError) add = <Note>Your profiles could not be read.</Note>
  else {
    add = (
      <Note>
        Create a profile to add skills from this pack.
        <Button variant="outline" size="sm" onClick={actions.startCreate}><PlusIcon data-icon="inline-start" />New profile</Button>
      </Note>
    )
  }
  const info = installedPackInfo(p)
  const title = packTitle(p)
  return (
    <>
      <div className="detail-head flex flex-wrap items-start gap-2">
        <div className="min-w-36 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {p.id.startsWith("installed:") ? <HarnessIcon packId={p.id} className="size-5 text-foreground" /> : null}
            <h2 className="text-[17px] font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</h2>
          </div>
          <div className="sub mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={p.source}>
            {info ? `${info.compactPath}${switchInfo.systemCount ? ` · ${switchInfo.systemCount} system kept on` : ""}` : `${p.author} · ${p.source}`}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isUpdatablePack(p) ? (
            state.data?.packUpdates === "on" ? (
              <Button variant="outline" size="sm" disabled={busy} title="Fetch an update from this pack's source" onClick={() => void run(() => request("packdeck.update", { id: p.id }), `Updating ${title}`)}>Update pack</Button>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} title="Pack updates are off by default; open Settings to allow manual pack updates" onClick={() => actions.go("settings")}>Enable pack updates</Button>
            )
          ) : null}
          <PackBadge pack={p} />
          {switchInfo.total > 0 ? (
            <div className="flex max-w-full items-center gap-2">
              <Badge className="h-auto min-w-0 shrink whitespace-normal" variant={switchInfo.leftOut ? "warning" : switchInfo.checked && (p.id.startsWith("installed:") || activePack) ? "success" : "secondary"}>{switchInfo.statusText}</Badge>
              <PanelSwitch checked={switchInfo.checked} allowedOnly={!p.id.startsWith("installed:") && switchInfo.checked && !activePack} profilesUnread={Boolean(profilesError)} label={`Switch ${title}`} disabled={busy} onChange={() => actions.togglePack(p.id, !switchInfo.checked)} />
            </div>
          ) : null}
        </div>
      </div>
      {add}
      <ContentsSummary
        label="Contents"
        focusKey={`pack-contents-toggle:${p.id}`}
        skillsCount={p.skills.length}
        hooks={hooks.filter((h) => h.packId === p.id)}
        agents={subagents.filter((a) => a.packId === p.id)}
        mcpServers={mcpServers.filter((m) => m.packId === p.id)}
        commands={commands.filter((c) => c.packId === p.id)}
        parts={parts.filter((part) => part.packId === p.id)}
        partsError={partsError}
      />
      {skills.length !== p.skills.length ? (
        <span className="text-xs text-muted-foreground">{`Showing ${skills.length} of ${count(p.skills.length, "skill")}`}</span>
      ) : null}
      {!p.libraryOnly && skills.length ? (
        <Card size="sm" className="py-0">
          <Table>
            <TableBody>
              {skills.map((s) => {
                const inside = inProfile(target, p.id, s.name)
                const taken = !inside && memberNames.has(s.name)
                const library = !p.id.startsWith("installed:")
                const folder = library ? undefined : installed.find((item) => item.packId === p.id && item.relativePath === (s.relativePath ?? s.name))
                const noReader = Boolean(folder && readerless(folder))
                const offFor = library ? enabled.agents.filter((agent) => !enabled(p.id, s.name, agent, s.relativePath)) : []
                const kept = library ? enabled.kept(p.id, s.name) : []
                const grokSettings = library ? enabled.grokSettingsOff(p.id, s.name) : undefined
                const elsewhere = library ? enabled.offElsewhere(p.id, s.name, s.relativePath) : []
                const locked = folder ? lockReasons(folder, labels) : []
                const isOn = folder && locked.length ? installedOn(folder) : enabled(p.id, s.name, undefined, s.relativePath)
                const { activeInProfile: activeSkill, omissions } = profileActivity(profiles, s)
                const reach = library && !p.libraryOnly ? enabled.reach(p.id, s.name, enabled.agents, !isOn) : []
                const offWhy = [
                  ...elsewhere.map((where) => `the switch of ${skillIn(where)} for ${agentList(where.agents)}`),
                  grokSettings === "off-external" ? "~/.grok/config.toml, which switching it on here leaves as it is" : grokSettings === "off-packdeck" ? "an entry Packdeck wrote in ~/.grok/config.toml, which switching it on here takes out" : "",
                ].filter(Boolean)
                return (
                  <TableRow key={s.studioKey ?? `${s.packId}:${s.relativePath ?? s.name}`} className="hover:bg-transparent">
                    <TableCell className="px-3 whitespace-normal max-[680px]:px-1.5">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                        <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" data-focus-key={`library-reader:${p.id}:${s.name}`} onClick={() => actions.openReader(p.id, s.name, s.relativePath, "rendered", undefined, s.studioKey)}>{s.name}</Button>
                        {s.system ? <Badge variant="secondary">system</Badge> : null}
                        {noReader ? <Badge variant="secondary" title={NO_READER_NOTE}>No agent</Badge> : null}
                        {locked.length ? <Badge variant="secondary" title={locked.join("\n")}>Locked</Badge> : !isOn ? <Badge variant="secondary">{library ? "Excluded" : "off"}</Badge> : library && activeSkill ? <Badge variant="success">Active in profile</Badge> : library ? <Badge variant="secondary">In library</Badge> : null}
                        {omissions?.map((row) => <Badge key={row.profile} variant="warning" className="h-auto max-w-full rounded-lg whitespace-normal [overflow-wrap:anywhere]" title={omissionReason(row)}>{omissionLabel(row)}</Badge>)}
                        {isOn && offFor.length ? (
                          <Badge variant="secondary" title={offWhy.length ? `Off by ${offWhy.join("; ")}.${elsewhere.length ? ` Switching ${s.name} on here leaves those agents off.` : ""}` : undefined}>{count(offFor.length, "agent")} off</Badge>
                        ) : null}
                        {kept.length ? <Badge variant="secondary" title={`Kept on: ${kept.map((agent) => keptWhy(s.name, agentList([agent]), enabled.keptPlugin(p.id, s.name, agent))).join("; ")}.`}>{`${agentList(kept)} kept on`}</Badge> : null}
                      </div>
                      <SkillDescription pack={p.id} skill={s.name} relativePath={s.relativePath} studioKey={s.studioKey} />
                    </TableCell>
                    <TableCell className="w-px px-2 text-right max-[680px]:px-1">
                      {grokOnly(p) || !target ? null : inside ? (
                        <Badge variant={omissions?.some((row) => row.profile === target.name) ? "secondary" : "success"} className="h-auto w-max max-w-32 text-left max-[680px]:max-w-20 whitespace-normal [overflow-wrap:anywhere]">{`In ${target.name}`}</Badge>
                      ) : taken ? (
                        <Badge variant="warning" title="This profile already holds a skill with this name">Name taken</Badge>
                      ) : (
                        <Button variant="outline" size="xs" aria-label={`Add ${s.name} to ${target.name}`} data-focus-key={`skill-add:${p.id}:${s.name}`} disabled={busy} onClick={() => actions.addMember(p.id, s.name)}>
                          <PlusIcon data-icon="inline-start" />Add
                        </Button>
                      )}
                    </TableCell>
                    <TableCell className="w-px px-2 text-right max-[680px]:px-1">
                      <div className="flex items-center justify-end gap-1.5">
                        <SharedSwitchBadge pack={p.id} name={s.name} copies={switchedCopies(p, s.name)} reach={reach} />
                        <PanelSwitch checked={isOn} allowedOnly={library && isOn && !activeSkill} profilesUnread={Boolean(profilesError)} label={switchLabel(`Switch ${s.name}`, switchedCopies(p, s.name), p.id, reach)} disabled={busy || locked.length > 0 || (noReader && !folder!.quarantined)} onChange={() => actions.toggleSkill(p.id, s.name, s.relativePath)} />
                      </div>
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
        </Card>
      ) : null}
      {state.confirmPack === p.id ? (
        <div className="flex flex-col items-start gap-2 text-xs">
          <p>{`Remove ${title} from the library? Its source files stay.`}</p>
          {holders.length ? <div className="flex flex-wrap items-center gap-2"><span>First remove this pack from each profile:</span>{holders.map((profile) => <Button key={profile.name} variant="outline" size="xs" onClick={() => set({ view: "profiles", profileOpen: profile.name, selected: profile.name, target: profile.name, create: false, confirmPack: "" })}>{`Open ${profile.name}`}</Button>)}</div> : null}
          {switched ? <div className="flex flex-wrap items-center gap-2"><span>Restore settings before removing this pack.</span><Button variant="outline" size="xs" onClick={() => set({ restoreOpen: true })}>Review Restore</Button></div> : null}
          <div className="flex flex-wrap gap-2">
            <Button variant="destructive" size="sm" disabled={busy || Boolean(holders.length || switched)} onClick={() => void run(async () => { const removed = await request("packdeck.pack.remove", { pack: p.id }); set({ confirmPack: "", pack: "" }); return removed }, `Removing ${title}`)}>Confirm remove</Button>
            <Button variant="outline" size="sm" onClick={() => set({ confirmPack: "" })}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{p.source}</span>
          <Button variant="destructive" size="sm" data-focus-key={`pack-remove:${p.id}`} disabled={busy} onClick={() => set({ confirmPack: p.id })}>Remove pack</Button>
        </div>
      )}
    </>
  )
}

function SkillDescription({ pack, skill, relativePath, studioKey }: { pack: string; studioKey?: string; skill: string; relativePath?: string }) {
  const description = useDescription(pack, skill, relativePath, studioKey)
  return description ? <div className="sub mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</div> : null
}
