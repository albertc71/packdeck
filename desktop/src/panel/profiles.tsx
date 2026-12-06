// Profiles: the list of profiles beside the chosen one's whole packs and single skills.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { FileIcon, PlusIcon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { count, installedPackInfo, packTitle, request, type Member, type Pack, type Profile } from "./model"
import { useKeepShown, usePanel } from "./panel-state"
import { Cap, EmptyView, IconButton, ListPane, Note, PackBadge, PanelSwitch, Row, Rows } from "./parts"

export function Profiles() {
  const { state, set, run, profiles, installed, packFor, profileFor, memberSkills, enabled, clashes, actions } = usePanel()
  const busy = state.busy
  const packChecked = (pack: Pack | undefined) => {
    if (!pack || pack.libraryOnly) return { total: 0, checked: false }
    if (pack.id.startsWith("installed:")) {
      const items = installed.filter((item) => item.packId === pack.id)
      if (items.length > 0) {
        const toggleable = items.filter((item) => !item.system && item.states.some((s) => s.canToggle))
        const onCount = toggleable.filter((item) => item.states.some((s) => s.status === "on" || s.status === "custom-external")).length
        return { total: toggleable.length, checked: onCount > 0 }
      }
    }
    const toggleable = pack.skills.filter((s) => !s.system)
    return { total: toggleable.length, checked: toggleable.some((s) => enabled(pack.id, s.name)) }
  }
  const summary = (p: Profile) => `${count(memberSkills(p).length, "skill")} · ${count(p.members.filter((m) => !m.skillName).length, "whole pack")}`
  const clashIn = (profile: string, skill: string) => clashes.some((c) => c.name === skill && c.profiles.includes(profile))
  const toggle = (p: Profile) => void run(() => request("packdeck.profile.switch", { name: p.name, enabled: !p.on }))
  const create = () => void run(async () => {
    const name = state.name.trim()
    if (!name) throw new Error("Enter a profile name.")
    await request("packdeck.profile.create", { name })
    set({ name: "", create: false, selected: name, target: name })
  })
  const createRow = state.create ? (
    <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); create() }}>
      <Input id="input-name" className="h-7 text-[12.5px]" placeholder="New profile name" aria-label="New profile name" autoFocus value={state.name} onChange={(e) => set({ name: e.target.value })} />
      <Button type="submit" size="sm" disabled={busy}>Create</Button>
    </form>
  ) : null
  useKeepShown("selected", (profileFor(state.selected) ?? profiles[0])?.name, Boolean(profileFor(state.selected)))
  if (!profiles.length) {
    if (!state.create) return <EmptyView kind="profiles" />
    return (
      <>
        <ListPane head={<><Cap>0 profiles</Cap>{createRow}</>} />
        <div className="detail flex min-w-0 flex-1"><EmptyView kind="profiles" /></div>
      </>
    )
  }
  const p = profileFor(state.selected) ?? profiles[0]
  const remove = (m: Member) => () => void run(() => request("packdeck.profile.remove", { name: p.name, pack: m.packId, ...(m.skillName ? { skill: m.skillName } : {}) }))
  const whole = p.members.filter((m) => !m.skillName), single = p.members.filter((m) => m.skillName)
  return (
    <>
      <ListPane head={<><div className="flex items-center gap-2"><Cap>{count(profiles.length, "profile")}</Cap><Button variant="outline" size="sm" data-focus-key="profiles-all-off" disabled={busy || !profiles.some((q) => q.on)} onClick={actions.allProfilesOff} className="ml-auto h-6 px-2 text-[11.5px]">All profiles off</Button></div>{createRow}</>}>
        <Rows label="Profiles" shows={`profiles\n${profiles.map((q) => q.name).join("\n")}`}>
          {profiles.map((q) => (
            <Row
              key={q.name}
              selected={q.name === p.name}
              title={q.name}
              sub={summary(q)}
              focusKey={`profile:${q.name}`}
              disabled={busy}
              onSelect={() => set({ selected: q.name, target: q.name })}
            >
              {clashes.some((c) => c.profiles.includes(q.name)) ? <Badge variant="warning">clash</Badge> : null}
              <PanelSwitch checked={q.on} label={`Switch ${q.name}`} disabled={busy} onChange={() => toggle(q)} />
            </Row>
          ))}
        </Rows>
      </ListPane>
      <div key={`profiles\n${p.name}`} className="detail flex min-w-0 flex-1 flex-col gap-4 overflow-auto px-5 pt-4 pb-5 *:shrink-0">
        <div className="detail-head flex items-start gap-2.5">
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold tracking-tight [overflow-wrap:anywhere]">{p.name}</h2>
            <div className="sub text-xs text-muted-foreground">{summary(p)}</div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            <Badge variant={p.on ? "success" : "secondary"}>{p.on ? "On" : "Off"}</Badge>
            <PanelSwitch checked={p.on} label={`Switch ${p.name}`} disabled={busy} onChange={() => toggle(p)} />
          </div>
        </div>
        {whole.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Whole packs</Cap>
            {whole.map((m) => {
              const pack = packFor(m.packId)
              const info = pack ? installedPackInfo(pack) : null
              const title = pack ? packTitle(pack) : m.packId
              const sw = packChecked(pack)
              return (
                <Card key={m.packId} size="sm" className="gap-0 py-0">
                  <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                    {pack?.id.startsWith("installed:") ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" /> : null}
                    <b className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</b>
                    <span className="text-xs text-muted-foreground">{info ? info.compactPath : (pack?.author ?? "")}</span>
                    {pack ? <PackBadge pack={pack} /> : null}
                    <span className="flex-1" />
                    {sw.total > 0 && pack ? (
                      <PanelSwitch checked={sw.checked} label={`Switch ${title} folder`} disabled={busy} onChange={() => actions.togglePack(pack.id, !sw.checked)} />
                    ) : null}
                    <Button variant="ghost" size="sm" aria-label={`Remove ${m.packId} from ${p.name}`} data-focus-key={`member-remove:${p.name}:${m.packId}:`} disabled={busy} onClick={remove(m)}>Remove</Button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 px-3 pb-2.5">
                    {(pack?.skills ?? []).map((s) => (
                      <Button
                        key={s.name}
                        variant="outline"
                        size="xs"
                        className={`h-auto min-h-6 max-w-full font-normal whitespace-normal [overflow-wrap:anywhere] text-left ${clashIn(p.name, s.name) ? "border-warning-border text-warning-foreground" : ""}`}
                        aria-label={`Read ${s.name}`}
                        data-focus-key={`profile-reader:${p.name}:${s.packId}:${s.name}`}
                        disabled={busy}
                        onClick={() => actions.openReader(s.packId, s.name)}
                      >
                        <FileIcon data-icon="inline-start" />{s.name}
                      </Button>
                    ))}
                  </div>
                </Card>
              )
            })}
          </section>
        ) : null}
        {single.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Single skills</Cap>
            <Card size="sm" className="py-0">
              <Table>
                <TableBody>
                  {single.map((m) => (
                    <TableRow key={`${m.packId}\n${m.skillName}`} className="hover:bg-transparent">
                      <TableCell className="px-3 whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" data-focus-key={`profile-reader:${p.name}:${m.packId}:${m.skillName}`} disabled={busy} onClick={() => actions.openReader(m.packId, m.skillName!)}>{m.skillName}</Button>
                          <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{m.packId}</Badge>
                          {clashIn(p.name, m.skillName!) ? <Badge variant="warning">clash</Badge> : null}
                        </div>
                      </TableCell>
                      <TableCell className="w-px px-3 text-right">
                        <IconButton label={`Remove ${m.skillName} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:${m.packId}:${m.skillName}`} disabled={busy} onClick={remove(m)}><XIcon /></IconButton>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Card>
          </section>
        ) : null}
        {!p.members.length ? <Note>No packs or skills in this profile yet.</Note> : null}
        <div>
          <Button variant="outline" disabled={busy} onClick={() => { set({ target: p.name }); actions.go("library") }}>
            <PlusIcon data-icon="inline-start" />Add skills from Library
          </Button>
        </div>
      </div>
    </>
  )
}
