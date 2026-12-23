// Profiles: the list of profiles beside the chosen one's whole packs and single skills.
import * as React from "react"
import { Popover } from "@base-ui/react/popover"

import { HarnessIcon } from "@/components/harness-icons"
import { BotIcon, ChevronDownIcon, ChevronRightIcon, CommandIcon, FileIcon, FolderIcon, LayersIcon, LibraryIcon, LinkIcon, PlusIcon, ScanLineIcon, ServerIcon, WebhookIcon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { harnessCapabilities } from "./hub-shared"
import { ContentsSummary } from "./contents-summary"
import { count, installedPackInfo, isSkillMember, isWholePackMember, packSwitchState, packTitle, request, type Member, type Profile } from "./model"
import { useKeepShown, usePanel } from "./panel-state"
import { Cap, IconButton, ListPane, PackBadge, PanelSwitch, Row, Rows, SwitchActions } from "./parts"
import { ProfileSyncDialog, type ProfileSyncMode } from "./profile-sync-dialog"
import { SaveCurrentProfileDialog } from "./save-current-profile-dialog"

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
  const { state, set, packs, installed, hooks, subagents, mcpServers, commands, agents, actions } = usePanel()
  const skills = packs.reduce((total, p) => total + p.skills.length, 0)
  const detected = installed.length
  const hasCurrentItems = detected > 0 || hooks.length > 0 || subagents.length > 0 || mcpServers.length > 0 || commands.length > 0
  // Creating a profile leads while no installed skill is on, because a saved profile would then hold no skills.
  const canSaveSkills = installed.some((item) => !item.system && !item.quarantined && item.states.some((s) => s.status === "on" || s.status === "custom-external"))
  const [otherWays, setOtherWays] = React.useState(false)
  const foundAgents = agents.filter((agent) => !agent.paused && harnessCapabilities(agent).detected).map((agent) => agent.display)
  const agentListText = foundAgents.length > 1
    ? `${foundAgents.slice(0, -1).join(", ")} and ${foundAgents.at(-1)}`
    : foundAgents[0] ?? ""
  const description = state.create
    ? "Choose skills after you create the profile. You decide when to turn it on."
    : detected
      ? `Packdeck found ${count(detected, "installed skill")}${agentListText ? ` across ${agentListText}` : ""}. ${canSaveSkills ? "Save your current setup as a profile" : "Create a profile, choose what it holds"}, then review its impact before switching it on.`
      : skills
        ? `Your library has ${count(skills, "skill")}. Create a profile, choose what it holds, then review its impact before switching it on.`
        : "No skills found yet. Add a pack from a link or folder, or scan your agent skill folders, then group skills into a profile."
  return (
    <div className="flex w-full overflow-auto">
      <Empty className="m-auto max-w-md flex-none gap-5">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-14 rounded-2xl bg-brand-soft text-brand-foreground">
            <LayersIcon className="size-7" />
          </EmptyMedia>
          <EmptyTitle className="text-xl font-semibold">{state.create ? "Name your first profile" : "Group skills into profiles"}</EmptyTitle>
          <EmptyDescription>{description}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent className="max-w-xs">
          {state.create ? <ProfileForm /> : (
            <>
              {!detected && !skills ? (
                <>
                  <Button variant="brand" size="lg" onClick={actions.startAdd}>
                    <LinkIcon />Add pack
                  </Button>
                  <Button variant="outline" disabled={state.busy} onClick={actions.scan}>
                    <ScanLineIcon />Scan installed skills
                  </Button>
                  <Button variant="outline" data-focus-key="first-profile" onClick={actions.startCreate}>
                    <PlusIcon />Create first profile
                  </Button>
                  <Button variant="outline" data-focus-key="profiles-import" onClick={onImport}>
                    Import profiles
                  </Button>
                </>
              ) : (
                <>
                  {canSaveSkills ? (
                    <>
                      <Button variant="brand" size="lg" data-focus-key="save-current-profile" onClick={actions.startCaptureProfile}>
                        Save my current setup
                      </Button>
                      <Button variant="outline" aria-expanded={otherWays} data-focus-key="other-ways" onClick={() => setOtherWays((open) => !open)}>
                        Other ways to start{otherWays ? <ChevronDownIcon data-icon="inline-end" /> : <ChevronRightIcon data-icon="inline-end" />}
                      </Button>
                    </>
                  ) : null}
                  {!canSaveSkills || otherWays ? (
                    <>
                      <Button variant={canSaveSkills ? "outline" : "brand"} size={canSaveSkills ? "default" : "lg"} data-focus-key="first-profile" onClick={actions.startCreate}>
                        <PlusIcon />Create first profile
                      </Button>
                      {hasCurrentItems && !canSaveSkills ? (
                        <Button variant="outline" data-focus-key="save-current-profile" onClick={actions.startCaptureProfile}>
                          Save current setup as profile
                        </Button>
                      ) : null}
                      <Button variant="outline" data-focus-key="profiles-import" onClick={onImport}>
                        Import profiles
                      </Button>
                      <Button variant="outline" onClick={actions.startAdd}>
                        <LinkIcon />Add pack
                      </Button>
                    </>
                  ) : null}
                  {skills ? (
                    <Button variant="ghost" onClick={() => actions.go("skills", "all", "skills")}>
                      <LibraryIcon />Browse {count(skills, "skill")}
                    </Button>
                  ) : null}
                </>
              )}
              <div className="mt-1 flex flex-wrap justify-center gap-2 text-xs text-muted-foreground">
                <Button variant="link" size="xs" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => actions.go("skills", "all", "hooks")}>Hooks &amp; approvals</Button>
                <span aria-hidden="true">·</span>
                <Button variant="link" size="xs" className="h-auto p-0 text-xs text-muted-foreground" onClick={() => set({ view: "settings", reader: null, confirmRestore: true })}>Restore settings</Button>
              </div>
            </>
          )}
        </EmptyContent>
      </Empty>
    </div>
  )
}

// In place of the first-run screen, which would say there are no profiles. The notice above the view names the file.
function UnreadProfiles() {
  return (
    <div className="flex w-full overflow-auto" data-testid="profiles-unread">
      <Empty className="m-auto max-w-md flex-none gap-5">
        <EmptyHeader>
          <EmptyMedia variant="icon" className="size-14 rounded-2xl">
            <LayersIcon className="size-7" />
          </EmptyMedia>
          <EmptyTitle>Your profiles cannot be shown</EmptyTitle>
          <EmptyDescription>Packdeck could not read profiles.json and left it as it is. Your profiles show here again as soon as the file is fixed.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    </div>
  )
}

export function Profiles() {
  const { state, set, run, profiles, profilesError, bindings, bindingsError, packs, installed, hooks, subagents, mcpServers, commands, parts, partsError, packFor, profileFor, memberSkills, enabled, clashes, actions } = usePanel()
  const [syncMode, setSyncMode] = React.useState<ProfileSyncMode | null>(null)
  const [profileAction, setProfileAction] = React.useState<"rename" | "duplicate" | "delete" | null>(null)
  const [actionName, setActionName] = React.useState("")
  const [pickerPack, setPickerPack] = React.useState("")
  const [bindInput, setBindInput] = React.useState("")
  React.useEffect(() => { setProfileAction(null); setBindInput("") }, [state.selected])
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
        {profilesError ? <UnreadProfiles /> : <FirstProfile onImport={() => setSyncMode("import")} />}
        {syncMode ? <ProfileSyncDialog mode={syncMode} onClose={() => setSyncMode(null)} /> : null}
        {state.captureProfileOpen ? <SaveCurrentProfileDialog onClose={() => set({ captureProfileOpen: false })} /> : null}
      </>
    )
  }
  const p = profileFor(state.selected) ?? profiles[0]
  const profileBindings = bindings.filter((item) => item.profile === p.name)
  const othersOn = profiles.some((item) => item.name !== p.name && item.on)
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
  const availablePacks = packs.filter((pack) => !pack.libraryOnly)
  const pickedPack = availablePacks.find((pack) => pack.id === pickerPack)
  const addSkills = (
    <Popover.Root>
      <Popover.Trigger render={<Button variant={p.members.length ? "outline" : "brand"} size="sm" />}>
        <PlusIcon data-icon="inline-start" />Add skills
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="end" className="z-50">
          <Popover.Popup aria-label="Add skills to profile" className="flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-lg border bg-popover p-3 text-popover-foreground shadow-md">
            <NativeSelect aria-label="Pack to add from" value={pickedPack?.id ?? ""} onChange={(event) => setPickerPack(event.target.value)}>
              <NativeSelectOption value="">Choose a pack</NativeSelectOption>
              {availablePacks.map((pack) => <NativeSelectOption key={pack.id} value={pack.id}>{packTitle(pack)}</NativeSelectOption>)}
            </NativeSelect>
            {pickedPack ? <div className="flex max-h-48 flex-col gap-1 overflow-auto">
              <Button size="xs" variant="outline" disabled={busy || p.members.some((member) => isWholePackMember(member) && member.packId === pickedPack.id)} onClick={() => void run(() => request("packdeck.profile.add", { name: p.name, pack: pickedPack.id }), `Adding ${packTitle(pickedPack)} to ${p.name}`)}>Add whole pack</Button>
              {pickedPack.skills.map((skill) => <Button key={skill.relativePath ?? skill.name} size="xs" variant="ghost" className="justify-start" disabled={busy || p.members.some((member) => isSkillMember(member) && member.packId === pickedPack.id && (!member.skillName || member.skillName === skill.name))} onClick={() => void run(() => request("packdeck.profile.add", { name: p.name, pack: pickedPack.id, skill: skill.name, ...(skill.relativePath ? { relativePath: skill.relativePath } : {}) }), `Adding ${skill.name} to ${p.name}`)}>{skill.name}</Button>)}
            </div> : null}
            <Button size="xs" variant="ghost" className="justify-start border-t pt-2 text-muted-foreground" onClick={() => { set({ target: p.name, search: "", filter: "all" }); actions.go("skills", "packs", "skills") }}>
              Browse all in Skills
            </Button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
  const active = profiles.filter((q) => q.on).length
  return (
    <>
      <ListPane head={
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Cap>{active} of {profiles.length} on</Cap>
            <span className="ml-auto"><SwitchActions label="Profile actions" action="Turn off all profiles" disabled={busy || !active} onAction={actions.allProfilesOff} /></span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" data-focus-key="profiles-export" disabled={busy} onClick={() => setSyncMode("export")} className="flex-1">Export</Button>
            <Button variant="outline" size="xs" data-focus-key="profiles-import" disabled={busy} onClick={() => setSyncMode("import")} className="flex-1">Import</Button>
          </div>
          <Button variant="outline" size="xs" data-focus-key="save-current-profile" disabled={busy} onClick={actions.startCaptureProfile} className="w-full">Save current setup</Button>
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
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" disabled={busy} onClick={() => { setActionName(p.name); setProfileAction("rename") }}>Rename</Button>
            <Button variant="outline" size="xs" disabled={busy} onClick={() => { setActionName(`${p.name} copy`); setProfileAction("duplicate") }}>Duplicate</Button>
            <Button variant="outline" size="xs" disabled={busy} onClick={() => setProfileAction("delete")}>Delete</Button>
            {p.members.length ? addSkills : null}
            <span className={`ml-1 text-xs font-medium ${p.on ? "text-success-foreground" : "text-muted-foreground"}`}>{p.on ? "On" : "Off"}</span>
            <PanelSwitch checked={p.on} label={`Switch ${p.name}`} disabled={busy} onChange={() => toggle(p)} />
          </div>
        </div>
        {profileAction ? <form className="flex flex-wrap items-end gap-2 rounded-lg border p-3" onSubmit={(event) => {
          event.preventDefault()
          const name = p.name, nextName = actionName.trim(), operation = profileAction
          void run(async () => {
            if (operation === "delete") {
              await request("packdeck.profile.delete", { name })
              set({ selected: "", target: "" })
            } else {
              await request(`packdeck.profile.${operation}`, { name, nextName })
              set({ selected: nextName, target: nextName })
            }
            setProfileAction(null)
          }, `${operation === "delete" ? "Deleting" : operation === "rename" ? "Renaming" : "Duplicating"} ${name}`)
        }}>
          {profileAction === "delete" ? <p className="flex-1 text-sm">{`Delete ${p.name}? Its packs remain in the library.${profileBindings.length ? ` ${count(profileBindings.length, "folder binding")} will be removed.` : ""}`}</p> : <label className="flex min-w-40 flex-1 flex-col gap-1 text-xs">{profileAction === "rename" ? "New profile name" : "Name of copy"}<Input autoFocus value={actionName} onChange={(event) => setActionName(event.target.value)} /></label>}
          {p.on && profileAction !== "duplicate" ? <p className="w-full text-xs text-muted-foreground">Turn this profile off first; this action does not change agent settings.</p> : null}
          <Button type="button" variant="outline" size="sm" onClick={() => setProfileAction(null)}>Cancel</Button>
          <Button type="submit" variant={profileAction === "delete" ? "destructive" : "brand"} size="sm" disabled={busy || (p.on && profileAction !== "duplicate") || (profileAction !== "delete" && !actionName.trim())}>{profileAction === "delete" ? "Confirm delete" : profileAction === "rename" ? "Save name" : "Create copy"}</Button>
        </form> : null}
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
        <section className="flex flex-col gap-2" data-testid="profile-folder-bindings">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Folder bindings</Cap>
            <span className="text-[11px] text-muted-foreground">Stored in ~/.packdeck/bindings.json · never in project repos</span>
            {othersOn || !p.on ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="ml-auto"
                disabled={busy}
                onClick={() => actions.useProfile(p.name, true)}
              >
                {`Switch to ${p.name} only`}
              </Button>
            ) : null}
          </div>
          <Card size="sm" className="gap-0 py-0">
            {bindingsError ? (
              <p className="border-b px-3.5 py-2.5 text-xs text-destructive-foreground [overflow-wrap:anywhere]" role="alert">{bindingsError}</p>
            ) : null}
            {profileBindings.length ? (
              <ul className="m-0 flex list-none flex-col divide-y p-0" aria-label={`Bound folders for ${p.name}`}>
                {profileBindings.map((binding) => (
                  <li key={binding.directory} className="flex flex-wrap items-center gap-2 px-3.5 py-2 text-xs">
                    <FolderIcon className="size-3.5 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{binding.directory}</span>
                    {!binding.exists ? <Badge variant="warning">Missing folder</Badge> : null}
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground hover:text-destructive-foreground"
                      data-focus-key={`binding-remove:${binding.directory}`}
                      aria-label={`Unbind ${binding.directory}`}
                      disabled={busy}
                      onClick={() => void run(() => request("packdeck.bindings.remove", { directory: binding.directory }), `Unbinding ${binding.directory}`)}
                    >
                      Unbind
                    </Button>
                  </li>
                ))}
              </ul>
            ) : !bindingsError ? (
              <p className="px-3.5 py-2.5 text-xs text-muted-foreground">No folders bound yet. Run <code className="font-mono">packdeck use</code> inside a bound folder to switch to this profile.</p>
            ) : null}
            <form
              className="flex flex-wrap items-center gap-2 border-t px-3.5 py-2.5"
              onSubmit={(event) => {
                event.preventDefault()
                const directory = bindInput.trim()
                if (!directory) return
                void run(async () => {
                  const result = await request("packdeck.bindings.set", { profile: p.name, directory }) as { previousProfile?: string | null; binding?: { directory: string } }
                  setBindInput("")
                  return result.previousProfile
                    ? { effects: [`Rebound ${result.binding?.directory ?? directory} from ${result.previousProfile} to ${p.name}.`] }
                    : { effects: [`Bound ${result.binding?.directory ?? directory} to ${p.name}.`] }
                }, `Binding folder to ${p.name}`)
              }}
            >
              <Input
                className="h-8 flex-[1_1_220px] font-mono text-xs"
                placeholder="/path/to/project (supports ~)"
                aria-label={`Directory to bind to ${p.name}`}
                value={bindInput}
                onChange={(event) => setBindInput(event.target.value)}
              />
              {window.packdeckPickDirectory ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void window.packdeckPickDirectory?.(bindInput).then((folder) => { if (folder) setBindInput(folder) }).catch((error) => set({ error: error instanceof Error ? error.message : String(error) }))}
                >
                  Browse folder
                </Button>
              ) : null}
              <Button type="submit" variant="outline" size="sm" disabled={busy || !bindInput.trim()}>
                Bind folder
              </Button>
            </form>
          </Card>
        </section>
        {whole.length ? (
          <section className="flex flex-col gap-2">
            <Cap>Whole packs</Cap>
            {whole.map((m) => {
              const pack = packFor(m.packId)
              const info = pack ? installedPackInfo(pack) : null
              const title = pack ? packTitle(pack) : m.packId
              const sw = pack ? packSwitchState(pack, installed, enabled, profiles) : { total: 0, onCount: 0, activeCount: 0, systemCount: 0, checked: false, statusText: "" }
              const gone = (state.data?.goneNames ?? []).filter((item) => item.profile === p.name && item.packId === m.packId)
              return (
                <Card key={m.packId} size="sm" className="gap-0 py-0">
                  <div className="flex flex-wrap items-center gap-2 border-b bg-surface px-3.5 py-2.5">
                    {pack?.id.startsWith("installed:") ? <HarnessIcon packId={pack.id} className="size-4 text-muted-foreground" /> : null}
                    <b className="min-w-0 font-semibold [overflow-wrap:anywhere]">{title}</b>
                    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{info ? info.compactPath : (pack?.author ?? "")}</span>
                    {pack ? <PackBadge pack={pack} /> : null}
                    <span className="flex-1" />
                    {sw.total > 0 && pack ? (
                      <div className="flex items-center gap-2" title="Allow or exclude this pack across all profiles">
                        <span className="text-xs text-muted-foreground">{sw.statusText}</span>
                        <PanelSwitch checked={sw.checked} allowedOnly={!pack.id.startsWith("installed:") && sw.checked && sw.activeCount === 0} label={`Switch ${title} folder`} disabled={busy} onChange={() => actions.togglePack(pack.id, !sw.checked)} />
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
                  {gone.length ? (
                    <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-2.5 text-xs">
                      <span className="text-muted-foreground">Gone from this folder, name still taken:</span>
                      {gone.map(({ name }) => (
                        <span key={name} className="flex max-w-full items-center gap-1 rounded-md border border-dashed pl-2">
                          <span className="min-w-0 [overflow-wrap:anywhere]">{name}</span>
                          <IconButton label={`Remove ${name} from ${p.name}`} size="icon-xs" data-focus-key={`member-remove:${p.name}:${m.packId}:${name}`} disabled={busy} onClick={remove({ packId: m.packId, skillName: name })}><XIcon /></IconButton>
                        </span>
                      ))}
                    </div>
                  ) : null}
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
            <Cap>Subagents</Cap>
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
                {packs.length ? "Choose a whole pack or pick individual skills from your library." : "Scan your agents’ skill folders or add a pack from a link or folder."}
              </EmptyDescription>
            </EmptyHeader>
            {packs.length ? addSkills : (
              <EmptyContent className="flex-row flex-wrap justify-center">
                <Button variant="brand" disabled={busy} onClick={actions.scan}><ScanLineIcon />Scan installed skills</Button>
                <Button variant="outline" onClick={actions.startAdd}><LinkIcon />Add pack</Button>
              </EmptyContent>
            )}
          </Empty>
        ) : null}
      </div>
      {syncMode ? <ProfileSyncDialog mode={syncMode} onClose={() => setSyncMode(null)} /> : null}
      {state.captureProfileOpen ? <SaveCurrentProfileDialog onClose={() => set({ captureProfileOpen: false })} /> : null}
    </>
  )
}
