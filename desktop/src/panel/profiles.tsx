// Profiles: the list of profiles beside the chosen one's whole packs and single skills.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { BotIcon, CommandIcon, FileIcon, LayersIcon, LibraryIcon, LinkIcon, PlusIcon, ScanLineIcon, ServerIcon, WebhookIcon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { ContentsSummary } from "./contents-summary"
import { count, installedPackInfo, isSkillMember, isWholePackMember, packSwitchState, packTitle, request, type Member, type Profile } from "./model"
import { useKeepShown, usePanel, viewOn } from "./panel-state"
import { Cap, IconButton, ListPane, PackBadge, PanelSwitch, Row, Rows } from "./parts"
import { ProfileSyncDialog, type ProfileSyncMode } from "./profile-sync-dialog"

function ProfileForm() {
  const { state, set, run, actions } = usePanel()
  const create = () => void run(async () => {
    const name = state.name.trim()
    if (!name) throw new Error("Enter a profile name.")
    await request("packdeck.profile.create", { name })
    set({ name: "", create: false, selected: name, target: name })
  }, state.name.trim() ? `Creating profile ${state.name.trim()}` : "Creating profile")
  const missingName = state.error === "Enter a profile name."
  return (
    <form
      aria-label="Create profile"
      className="flex w-full flex-col gap-2 text-left"
      onSubmit={(e) => { e.preventDefault(); create() }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) actions.cancelCreate()
      }}
    >
      <label htmlFor="input-name" className="text-xs font-medium">New profile name</label>
      <Input
        id="input-name"
        placeholder="e.g. Code review"
        autoFocus
        aria-invalid={missingName}
        value={state.name}
        onChange={(e) => set({ name: e.target.value, ...(missingName ? { error: "" } : {}) })}
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={actions.cancelCreate}>Cancel</Button>
        <Button type="submit" variant="brand" disabled={state.busy}>Create</Button>
      </div>
    </form>
  )
}

function FirstProfile({ onImport }: { onImport: () => void }) {
  const { state, packs, actions } = usePanel()
  const skills = packs.reduce((total, p) => total + p.skills.length, 0)
  return (
    <div className="flex w-full overflow-auto">
      <Empty className="m-auto max-w-md flex-none gap-5">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-14 rounded-2xl bg-brand-soft text-brand-foreground">
            <LayersIcon className="size-7" />
          </EmptyMedia>
          <EmptyTitle className="text-xl font-semibold">{state.create ? "Name your first profile" : "Group skills into profiles"}</EmptyTitle>
          <EmptyDescription>
            {state.create ? "Choose skills after you create the profile. You decide when to turn it on." : "Keep skills for a task together. Turn them all on or off with one switch."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="max-w-xs">
          {state.create ? <ProfileForm /> : (
            <>
              <Button variant="brand" size="lg" data-focus-key="first-profile" onClick={actions.startCreate}>
                <PlusIcon />Create first profile
              </Button>
              <Button variant="outline" data-focus-key="profiles-import" onClick={onImport}>
                Import profiles
              </Button>
              {skills ? (
                <Button variant="ghost" onClick={() => actions.go("skills", "all", "skills")}>
                  <LibraryIcon />Browse {count(skills, "skill")}
                </Button>
              ) : (
                <Button variant="ghost" disabled={state.busy} onClick={actions.scan}><ScanLineIcon />Scan installed skills</Button>
              )}
            </>
          )}
        </EmptyContent>
      </Empty>
    </div>
  )
}

export function Profiles() {
  const { state, set, run, profiles, packs, installed, hooks, subagents, mcpServers, commands, parts, partsError, packFor, profileFor, memberSkills, enabled, clashes, actions } = usePanel()
  const [syncMode, setSyncMode] = React.useState<ProfileSyncMode | null>(null)
  const busy = state.busy
  const summary = (p: Profile) => {
    const wholeCount = p.members.filter(isWholePackMember).length
    const hookCount = p.members.filter((m) => m.kind === "hook").length
    const agentCount = p.members.filter((m) => m.kind === "agent").length
    const mcpCount = p.members.filter((m) => m.kind === "mcp").length
    const cmdCount = p.members.filter((m) => m.kind === "command").length
    return [
      count(memberSkills(p).length, "skill"),
      count(wholeCount, "whole pack"),
      ...(hookCount ? [count(hookCount, "hook")] : []),
      ...(agentCount ? [count(agentCount, "agent")] : []),
      ...(mcpCount ? [count(mcpCount, "MCP")] : []),
      ...(cmdCount ? [count(cmdCount, "command")] : []),
    ].join(" · ")
  }
  const clashIn = (profile: string, name: string, kind: "skill" | "hook" | "agent" | "mcp" | "command") => {
    const needle = name.toLowerCase()
    return clashes.some((c) => (c.kind ?? "skill") === kind && c.profiles.includes(profile) && c.name.toLowerCase() === needle)
  }
  const toggle = (p: Profile) => actions.toggleProfile(p.name, !p.on)
  useKeepShown("selected", (profileFor(state.selected) ?? profiles[0])?.name, Boolean(profileFor(state.selected)))
  if (!profiles.length) {
    return (
      <>
        <FirstProfile onImport={() => setSyncMode("import")} />
        {syncMode ? <ProfileSyncDialog mode={syncMode} onClose={() => setSyncMode(null)} /> : null}
      </>
    )
  }
  const p = profileFor(state.selected) ?? profiles[0]
  const remove = (m: Member) => () => {
    const pack = packFor(m.packId)
    const what = m.memberName ?? m.skillName ?? (pack ? packTitle(pack) : m.packId)
    void run(() => request("packdeck.profile.remove", {
      name: p.name,
      pack: m.packId,
      ...(m.skillName ? { skill: m.skillName } : {}),
      ...(m.kind ? { kind: m.kind } : {}),
      ...(m.memberId ? { memberId: m.memberId } : {}),
      ...(m.memberName ? { memberName: m.memberName } : {}),
    }), `Removing ${what} from ${p.name}`)
  }
  const whole = p.members.filter(isWholePackMember)
  const single = p.members.filter((m) => isSkillMember(m) && Boolean(m.skillName))
  const hookMembers = p.members.filter((m) => m.kind === "hook")
  const agentMembers = p.members.filter((m) => m.kind === "agent")
  const mcpMembers = p.members.filter((m) => m.kind === "mcp")
  const commandMembers = p.members.filter((m) => m.kind === "command")
  const wholePackIds = new Set(whole.map((m) => m.packId))
  const profileHooks = hooks.filter((h) => wholePackIds.has(h.packId) || hookMembers.some((m) => m.memberId === h.id))
  const profileAgents = subagents.filter((a) => wholePackIds.has(a.packId) || agentMembers.some((m) => m.memberId === a.id || (m.packId === a.packId && m.memberName?.toLowerCase() === a.name.toLowerCase())))
  const profileMcp = mcpServers.filter((srv) => wholePackIds.has(srv.packId) || mcpMembers.some((m) => m.memberId === srv.id))
  const profileCommands = commands.filter((cmd) => wholePackIds.has(cmd.packId) || commandMembers.some((m) => (m.memberId ? m.memberId === cmd.id : m.packId === cmd.packId && m.memberName?.toLowerCase() === cmd.name.toLowerCase())))
  const profileParts = parts.filter((part) => (part.packId && wholePackIds.has(part.packId)) || hookMembers.some((m) => m.memberId === part.id) || mcpMembers.some((m) => m.memberId === part.id))
  const addSkills = (
    <Button
      variant={p.members.length ? "outline" : "brand"}
      onClick={() => {
        set({ target: p.name, search: "", filter: "all" })
        actions.go("skills", "packs", "skills")
      }}
    >
      <PlusIcon />Add skills
    </Button>
  )
  const active = profiles.filter((q) => q.on).length
  return (
    <>
      <ListPane head={
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Cap>{active} of {profiles.length} on</Cap>
            <Button variant="outline" size="xs" data-focus-key="profiles-all-off" disabled={busy || !active} onClick={actions.allProfilesOff} className="ml-auto">Turn all off</Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" data-focus-key="profiles-export" disabled={busy} onClick={() => setSyncMode("export")} className="flex-1">Export</Button>
            <Button variant="outline" size="xs" data-focus-key="profiles-import" disabled={busy} onClick={() => setSyncMode("import")} className="flex-1">Import</Button>
          </div>
          {state.create ? <ProfileForm /> : null}
        </>
      }>
        <Rows label="Profiles" shows={`profiles\n${profiles.map((q) => q.name).join("\n")}`}>
          {profiles.map((q) => (
            <Row
              key={q.name}
              selected={q.name === p.name}
              title={q.name}
              sub={summary(q)}
              focusKey={`profile:${q.name}`}
              onSelect={() => set({ selected: q.name, target: q.name })}
            >
              {clashes.some((c) => c.profiles.includes(q.name)) ? <Badge variant="warning">clash</Badge> : null}
              <PanelSwitch checked={q.on} label={`Switch ${q.name}`} disabled={busy} onChange={() => toggle(q)} />
            </Row>
          ))}
        </Rows>
      </ListPane>
      <div key={`profiles\n${p.name}`} className="detail flex min-w-0 flex-1 flex-col gap-5 overflow-auto p-5 max-[900px]:p-4 *:shrink-0">
        <div className="detail-head flex flex-wrap items-center gap-3 border-b pb-4">
          <div className="min-w-0 flex-[1_1_9rem]">
            <h2 className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]">{p.name}</h2>
            <div className="sub text-xs text-muted-foreground">{summary(p)}</div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {p.members.length ? addSkills : null}
            <span className={`ml-1 text-xs font-medium ${p.on ? "text-success-foreground" : "text-muted-foreground"}`}>{p.on ? "On" : "Off"}</span>
            <PanelSwitch checked={p.on} label={`Switch ${p.name}`} disabled={busy} onChange={() => toggle(p)} />
          </div>
        </div>
        <ContentsSummary
          label="Contents"
          focusKey={`profile-contents-toggle:${p.name}`}
          skillsCount={memberSkills(p).length}
          hooks={profileHooks}
          agents={profileAgents}
          mcpServers={profileMcp}
          commands={profileCommands}
          parts={profileParts}
          partsError={partsError}
        />
        {whole.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Whole packs</Cap>
            {whole.map((m) => {
              const pack = packFor(m.packId)
              const info = pack ? installedPackInfo(pack) : null
              const title = pack ? packTitle(pack) : m.packId
              const sw = pack ? packSwitchState(pack, installed, enabled) : { total: 0, checked: false, statusText: "" }
              return (
                <Card key={m.packId} size="sm" className="gap-0 py-0">
                  <div className="flex flex-wrap items-center gap-2 border-b bg-surface px-3.5 py-2.5">
                    {pack?.id.startsWith("installed:") ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" /> : null}
                    <b className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</b>
                    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{info ? info.compactPath : (pack?.author ?? "")}</span>
                    {pack ? <PackBadge pack={pack} /> : null}
                    <span className="flex-1" />
                    {sw.total > 0 && pack ? (
                      <div className="flex items-center gap-2" title="Switch this pack across all profiles">
                        <span className="text-xs text-muted-foreground">{sw.statusText}</span>
                        <PanelSwitch checked={sw.checked} label={`Switch ${title} folder`} disabled={busy} onChange={() => actions.togglePack(pack.id, !sw.checked)} />
                      </div>
                    ) : null}
                    <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-destructive-foreground" aria-label={`Remove ${m.packId} from ${p.name}`} data-focus-key={`member-remove:${p.name}:${m.packId}:`} disabled={busy} onClick={remove(m)}>Remove</Button>
                  </div>
                  <div className="flex flex-wrap gap-2 p-3.5">
                    {(pack?.skills ?? []).map((s) => (
                      <Button
                        key={s.studioKey ?? s.name}
                        variant="outline"
                        size="xs"
                        className={`h-auto min-h-7 max-w-full font-normal whitespace-normal [overflow-wrap:anywhere] text-left ${clashIn(p.name, s.name, "skill") ? "border-warning-border text-warning-foreground" : ""}`}
                        aria-label={`Read ${s.name}`}
                        data-focus-key={`profile-reader:${p.name}:${s.packId}:${s.name}`}
                        onClick={() => actions.openReader(s.packId, s.name, s.relativePath, "rendered", undefined, s.studioKey)}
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
                          <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" data-focus-key={`profile-reader:${p.name}:${m.packId}:${m.skillName}`} onClick={() => actions.openReader(m.packId, m.skillName!, m.relativePath)}>{m.skillName}</Button>
                          <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{m.packId.startsWith("installed:") ? <HarnessIcon packId={m.packId} className="size-3" /> : null}{packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}</Badge>
                          {clashIn(p.name, m.skillName!, "skill") ? <Badge variant="warning">clash</Badge> : null}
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
        {hookMembers.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Hooks</Cap>
            <Card size="sm" className="py-0">
              <Table>
                <TableBody>
                  {hookMembers.map((m) => {
                    const label = m.memberName ?? m.memberId ?? m.packId
                    const hookRecord = m.memberId ? hooks.find((h) => h.id === m.memberId) : undefined
                    const hookClashNames = [label]
                    if (hookRecord) {
                      const targetCmd = (hookRecord.kind === "http" ? hookRecord.url ?? "" : hookRecord.command ?? "").trim()
                      hookClashNames.push(`${hookRecord.event}:${(hookRecord.matcher ?? "").trim() || "*"}:${targetCmd}`)
                    }
                    const hasClash = hookClashNames.some((n) => clashIn(p.name, n, "hook"))
                    return (
                      <TableRow key={`hook\n${m.packId}\n${m.memberId ?? label}`} className="hover:bg-transparent">
                        <TableCell className="px-3 whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <WebhookIcon className="size-3.5 text-muted-foreground" />
                            {m.memberId ? (
                              <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" onClick={() => actions.openHookInspector(m.memberId!)}>{label}</Button>
                            ) : <span className="font-semibold">{label}</span>}
                            <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}</Badge>
                            {hasClash ? <Badge variant="warning">clash</Badge> : null}
                          </div>
                        </TableCell>
                        <TableCell className="w-px px-3 text-right">
                          <IconButton label={`Remove ${label} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:hook:${m.memberId ?? label}`} disabled={busy} onClick={remove(m)}><XIcon /></IconButton>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          </section>
        ) : null}
        {agentMembers.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Agents</Cap>
            <Card size="sm" className="py-0">
              <Table>
                <TableBody>
                  {agentMembers.map((m) => {
                    const label = m.memberName ?? m.memberId ?? m.packId
                    return (
                      <TableRow key={`agent\n${m.packId}\n${m.memberId ?? label}`} className="hover:bg-transparent">
                        <TableCell className="px-3 whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <BotIcon className="size-3.5 text-muted-foreground" />
                            {m.memberId ? (
                              <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" onClick={() => actions.openAgentInspector(m.memberId!)}>{label}</Button>
                            ) : <span className="font-semibold">{label}</span>}
                            <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}</Badge>
                            {clashIn(p.name, label, "agent") ? <Badge variant="warning">clash</Badge> : null}
                          </div>
                        </TableCell>
                        <TableCell className="w-px px-3 text-right">
                          <IconButton label={`Remove ${label} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:agent:${m.memberId ?? label}`} disabled={busy} onClick={remove(m)}><XIcon /></IconButton>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          </section>
        ) : null}
        {mcpMembers.length ? (
          <section className="flex flex-col gap-2">
            <Cap>MCP servers</Cap>
            <Card size="sm" className="py-0">
              <Table>
                <TableBody>
                  {mcpMembers.map((m) => {
                    const label = m.memberName ?? m.memberId ?? m.packId
                    return (
                      <TableRow key={`mcp\n${m.packId}\n${m.memberId ?? label}`} className="hover:bg-transparent">
                        <TableCell className="px-3 whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <ServerIcon className="size-3.5 text-muted-foreground" />
                            {m.memberId ? (
                              <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" onClick={() => actions.openMcpInspector(m.memberId!)}>{label}</Button>
                            ) : <span className="font-semibold">{label}</span>}
                            <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}</Badge>
                            {clashIn(p.name, label, "mcp") ? <Badge variant="warning">clash</Badge> : null}
                          </div>
                        </TableCell>
                        <TableCell className="w-px px-3 text-right">
                          <IconButton label={`Remove ${label} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:mcp:${m.memberId ?? label}`} disabled={busy} onClick={remove(m)}><XIcon /></IconButton>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          </section>
        ) : null}
        {commandMembers.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Commands</Cap>
            <Card size="sm" className="py-0">
              <Table>
                <TableBody>
                  {commandMembers.map((m) => {
                    const label = m.memberName ?? m.memberId ?? m.packId
                    const commandId = profileCommands.find((cmd) => cmd.id === m.memberId)?.id
                    return (
                      <TableRow key={`command\n${m.packId}\n${m.memberId ?? label}`} className="hover:bg-transparent">
                        <TableCell className="px-3 whitespace-normal">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <CommandIcon className="size-3.5 text-muted-foreground" />
                            {commandId ? (
                              <Button variant="link" className="link h-auto max-w-full shrink p-0 text-left font-mono font-semibold text-foreground [overflow-wrap:anywhere] whitespace-normal" onClick={() => actions.openCommandInspector(commandId)}>/{label}</Button>
                            ) : <span className="font-mono font-semibold">/{label}</span>}
                            <Badge variant="secondary" className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}</Badge>
                            {m.memberId && !commandId ? <Badge variant="warning">Unavailable</Badge> : null}
                            {clashIn(p.name, label, "command") ? <Badge variant="warning">clash</Badge> : null}
                          </div>
                        </TableCell>
                        <TableCell className="w-px px-3 text-right">
                          <IconButton label={`Remove ${label} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:command:${m.memberId ?? label}`} disabled={busy} onClick={remove(m)}><XIcon /></IconButton>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </Card>
          </section>
        ) : null}
        {!p.members.length ? (
          <Empty className="border bg-surface py-10">
            <EmptyHeader>
              <EmptyMedia variant="icon" className="size-10 bg-brand-soft text-brand-foreground"><LibraryIcon className="size-5" /></EmptyMedia>
              <EmptyTitle className="text-base font-semibold">No packs or skills in this profile yet.</EmptyTitle>
              <EmptyDescription>
                {packs.length ? "Choose a whole pack or pick individual skills from your library." : viewOn(state.data, "studio") ? "Scan your agents’ skill folders or add a pack from a link or folder." : "Scan your agents’ skill folders, or switch AI Studio on in Plugins to add a pack."}
              </EmptyDescription>
            </EmptyHeader>
            {packs.length ? addSkills : (
              <EmptyContent className="flex-row flex-wrap justify-center">
                <Button variant="brand" disabled={busy} onClick={actions.scan}><ScanLineIcon />Scan installed skills</Button>
                {viewOn(state.data, "studio") ? <Button variant="outline" onClick={actions.startAdd}><LinkIcon />Add pack</Button> : null}
              </EmptyContent>
            )}
          </Empty>
        ) : null}
      </div>
      {syncMode ? <ProfileSyncDialog mode={syncMode} onClose={() => setSyncMode(null)} /> : null}
    </>
  )
}
