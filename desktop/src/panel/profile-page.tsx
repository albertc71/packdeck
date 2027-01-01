// One profile's own page: everything it holds in one list, and what can be done with it.
import * as React from "react"
import { Popover } from "@base-ui/react/popover"

import { ChevronLeftIcon, CopyIcon, DownloadIcon, EllipsisIcon, FolderIcon, LibraryIcon, PencilIcon, PlayIcon, PlusIcon, TerminalIcon, Trash2Icon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

import { MOD_LEFT_OUT } from "../../../src/mod-words"
import { agentReach, hookNames, nameList, versionsText } from "./home-model"
import { APPROVAL_UNREAD, hookTitle, omissionFor, omissionReason } from "./hub-shared"
import { AgentStack, BACK, Fold, MEDIUM, MENU, MENU_ITEM, PAGE, Refusal, ScreenHeading, Sheet, SheetEnd, SMALL, useContents, useLoaded, useMenuFocus } from "./home-parts"
import { agentList, count, isSkillMember, isWholePackMember, keptByLink, packSwitchState, packTitle, request, type CatalogSkill, type Member, type PartItem, type Profile, type SkillOmission } from "./model"
import { ModsUnread } from "./mod-inspector"
import { modLabel, modLine, modsLeftOutOf } from "./mods-model"
import { acting, useDescription, useMods, usePanel } from "./panel-state"
import { PanelSwitch, StateWord, switchLabel } from "./parts"

type RowMenu = Array<{ label: string; run: () => void; focusKey?: string }>

export function ProfilePage({ profile: p, onExport }: { profile: Profile; onExport: () => void }) {
  const menu = useMenuFocus()
  const { state, set, run, agents, profiles, packs, installed, parts, partsError, needs, enabled, packFor, getCatalog, wantMany, generation, actions } = usePanel()
  const [action, setAction] = React.useState<"rename" | "duplicate" | "delete" | null>(null)
  const all = useContents()(p)
  const mods = useMods()
  const { reached } = agentReach(agents)
  const busy = state.busy
  const loaded = useLoaded(all.skills.map((skill) => skill.name))
  const othersOn = profiles.some((item) => item.name !== p.name && item.on)

  const wanted = JSON.stringify(all.skills.map((skill) => ({ pack: skill.packId, skill: skill.name, relativePath: skill.relativePath, studioKey: skill.studioKey })))
  React.useLayoutEffect(() => {
    wantMany(JSON.parse(wanted))
    return () => wantMany([])
  }, [wanted, generation, wantMany])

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
  const clashIn = (kind: string, ...names: string[]) => {
    for (const need of needs) {
      if (need.kind !== "clash" || (need.clash.kind ?? "skill") !== kind || !need.clash.profiles.includes(p.name) || !names.some((name) => name.toLowerCase() === need.clash.name.toLowerCase())) continue
      return need.versions === 1 ? `Also in ${nameList(need.clash.profiles.filter((name) => name !== p.name))}` : versionsText(need.versions)
    }
  }
  // A part that came with a whole pack leaves only with that pack.
  const packMenu = (packId: string): RowMenu => {
    const member = p.members.find((m) => isWholePackMember(m) && m.packId === packId)
    if (!member) return []
    const pack = packFor(packId), title = pack ? packTitle(pack) : packId
    const whole = pack ? packSwitchState(pack, installed, enabled, profiles) : null
    return [
      ...(pack && whole?.total ? [{ label: whole.checked ? `Turn all of ${title} off` : `Turn all of ${title} on`, run: () => actions.togglePack(pack.id, !whole.checked) }] : []),
      { label: `Remove ${title} from ${p.name}`, run: remove(member), focusKey: `member-remove:${p.name}:${packId}:` },
    ]
  }
  const menuFor = (packId: string, kind: string, matches: (m: Member) => boolean): RowMenu => {
    const member = p.members.find((m) => (m.kind ?? "skill") === kind && !isWholePackMember(m) && m.packId === packId && matches(m))
    return member ? [{ label: `Remove from ${p.name}`, run: remove(member), focusKey: `member-remove:${p.name}:${packId}:${member.skillName ?? member.memberId ?? member.memberName ?? ""}` }] : packMenu(packId)
  }
  const named = (id: string, name: string) => (m: Member) => (m.memberId ? m.memberId === id : m.memberName?.toLowerCase() === name.toLowerCase())
  const partFor = (id: string) => parts.find((part) => part.id === id)
  const catalog = getCatalog()

  const unopened = (state.data?.unopenedWholeFolders ?? []).filter((item) => item.profile === p.name)
  const unopenedPacks = new Set(unopened.map((item) => item.packId))
  // Members whose pack, or whose part, is no longer in the library still take a row, so they can be seen and removed.
  const lost = p.members.filter((m) => {
    if (isSkillMember(m)) {
      if (isWholePackMember(m) && unopenedPacks.has(m.packId)) return false
      const pack = packFor(m.packId)
      return !pack || Boolean(m.skillName && !pack.skills.some((skill) => skill.name === m.skillName))
    }
    const found: { id: string; packId: string; name?: string }[] = m.kind === "hook" ? all.hooks : m.kind === "mcp" ? all.servers : m.kind === "agent" ? all.subagents : all.commands
    return !found.some((item) => named(item.id, item.name ?? "")(m) && (Boolean(m.memberId) || item.packId === m.packId))
  })
  // Skills gone from an installed folder held whole still keep their names taken until released here.
  const gone = (state.data?.goneNames ?? []).filter((item) => item.profile === p.name)
  // A whole pack kept only for its manifest brings nothing to list, so the pack itself takes the row that can remove it.
  const bare = p.members.filter((m) => isWholePackMember(m) && packFor(m.packId) && !unopenedPacks.has(m.packId) && ![all.skills, all.hooks, all.servers, all.subagents, all.commands].some((items) => items.some((item) => item.packId === m.packId)))
  const empty = !p.members.length

  return (
    <div className={PAGE} data-testid="profile-page">
      <Button variant="ghost" className={BACK} data-focus-key="profile-back" onClick={() => actions.go("profiles")}><ChevronLeftIcon />Home</Button>
      <div className="mb-[22px] flex min-h-[50px] items-start gap-3">
        <div className="min-w-0 flex-1">
          <ScreenHeading className="text-2xl">{p.name}</ScreenHeading>
          <p className="mt-[3px] text-muted-foreground">{p.on ? reached.length ? `On in ${count(reached.length, "agent")}` : "On" : "Off"}</p>
        </div>
        <DropdownMenu onOpenChange={menu.onOpenChange}>
          <DropdownMenuTrigger ref={menu.trigger} render={<Button variant="ghost" size="icon" className="text-muted-foreground" aria-label="More for this profile" data-focus-key="profile-more" />}><EllipsisIcon /></DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} finalFocus={menu.finalFocus} className={MENU}>
            <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => { set({ error: "" }); setAction("rename") }}><PencilIcon />Rename</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => { set({ error: "" }); setAction("duplicate") }}><CopyIcon />Duplicate</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} disabled={busy || (p.on && !othersOn)} onClick={() => actions.useProfile(p.name, true)}><PlayIcon />Use only this profile</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} disabled={busy || empty} onClick={() => actions.openTerminalTest({ kind: "profile", name: p.name })}><TerminalIcon />Open in terminal</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} disabled={busy} data-focus-key="profiles-export" onClick={onExport}><DownloadIcon />Export</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className={MENU_ITEM} variant="destructive" disabled={busy} onClick={() => { set({ error: "" }); setAction("delete") }}><Trash2Icon />Delete</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="flex pt-1.5"><PanelSwitch checked={p.on} label={`Turn ${p.on ? "off" : "on"} ${p.name}`} focusKey={`profile-switch:${p.name}`} disabled={busy} onChange={() => actions.toggleProfile(p.name, !p.on)} /></span>
      </div>
      {partsError ? <Refusal>{partsError}</Refusal> : null}
      {empty ? null : <ModsUnread mods={mods} packsOnly className="mb-4" />}
      {empty ? (
        <div className="rounded-xl bg-muted px-5 py-9 text-center">
          <p className="font-medium">No skills in this profile yet</p>
          <p className="mt-1 text-[13px] text-muted-foreground">{packs.length ? "Pick them from your library." : "Add a pack someone shared, or look for the skills your agents have."}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {packs.length ? <AddSkills profile={p} lead /> : (
              <>
                <Button variant="brand" className={MEDIUM} onClick={actions.startAdd}>Add a link or folder</Button>
                <Button variant="outline" className={MEDIUM} disabled={busy} onClick={actions.scan}>Look for skills</Button>
              </>
            )}
          </div>
        </div>
      ) : (
        <ul aria-label={`In ${p.name}`} className="-mx-2.5 list-none p-0">
          {all.skills.map((skill) => {
            const item = catalog.find((entry) => entry.packId === skill.packId && entry.name === skill.name && (!skill.relativePath || entry.relativePath === skill.relativePath))
            return (
              <SkillRow key={skill.studioKey ?? `${skill.packId}\n${skill.relativePath ?? skill.name}`} omission={omissionFor(p, skill)} name={skill.name} packId={skill.packId} relativePath={skill.relativePath} studioKey={skill.studioKey} item={item}
                focusKey={`profile-reader:${p.name}:${skill.packId}:${skill.name}`} clash={clashIn("skill", skill.name)} off={!p.on} has={p.on ? loaded.get(skill.name) : undefined}
                menu={menuFor(skill.packId, "skill", (m) => m.skillName === skill.name)} />
            )
          })}
          {all.hooks.map((hook) => {
            const name = hook.name ?? hook.id
            return <CodeRow key={hook.id} off={!p.on} name={hookTitle(hook)} detail={`Hook, runs on ${hook.event}`} part={partFor(hook.id)} status={hook.approvalStatus} clash={clashIn("hook", ...hookNames(hook))}
              onOpen={() => actions.openHookInspector(hook.id)} menu={menuFor(hook.packId, "hook", named(hook.id, name))} />
          })}
          {modsLeftOutOf(p, mods?.list ?? []).map(({ id, mod }) => (
            <ItemRow key={id} name={mod.plugin} detail={mod.problem ? modLine(mod) : `${mod.file} stays out. ${MOD_LEFT_OUT}.`} focusKey={`mod-inspect:${id}`}
              onOpen={() => actions.openModInspector(id)} menu={[]}><StateWord tone="warn">Left out</StateWord><Kind>{modLabel(mod)}</Kind></ItemRow>
          ))}
          {all.servers.map((server) => (
            <CodeRow key={server.id} off={!p.on} name={server.name} detail="Tool server, starts a program your agents can call" part={partFor(server.id)} status={server.approvalStatus} clash={clashIn("mcp", server.name)}
              onOpen={() => actions.openMcpInspector(server.id)} menu={menuFor(server.packId, "mcp", named(server.id, server.name))} />
          ))}
          {all.subagents.map((agent) => (
            <ItemRow key={agent.id} active={p.on} name={agent.name} detail={agent.description || "Subagent"} clash={clashIn("agent", agent.name)} onOpen={() => actions.openAgentInspector(agent.id)}
              menu={menuFor(agent.packId, "agent", named(agent.id, agent.name))}><Kind>Subagent</Kind></ItemRow>
          ))}
          {all.commands.map((command) => (
            <ItemRow key={command.id} active={p.on} name={`/${command.name}`} detail={command.description || "Command"} clash={clashIn("command", command.name)} onOpen={() => actions.openCommandInspector(command.id)}
              menu={menuFor(command.packId, "command", named(command.id, command.name))}><Kind>Command</Kind></ItemRow>
          ))}
          {bare.map((m) => <ItemRow key={`bare:${m.packId}`} name={packTitle(packFor(m.packId)!)} detail="Whole pack. It has nothing a profile can turn on." menu={packMenu(m.packId)}><Kind>Pack</Kind></ItemRow>)}
          {unopened.map((item) => {
            const pack = packFor(item.packId)
            const reason = item.code === "EACCES" || item.code === "EPERM" ? `permission denied, ${item.code}` : item.code
            return (
              <ItemRow
                key={`unopened:${item.packId}`}
                name={pack ? packTitle(pack) : item.packId}
                wrapDetail
                detail={<>Packdeck could not open <span className="font-mono">{item.path}</span> ({reason}). Its skills&apos; names stay taken until the folder opens.</>}
                menu={packMenu(item.packId)}
              >
                <StateWord tone="warn">Can&apos;t open folder</StateWord>
              </ItemRow>
            )
          })}
          {lost.map((m, index) => {
            const label = m.memberName ?? m.skillName ?? m.memberId ?? m.packId
            return <ItemRow key={`lost:${index}`} name={m.kind === "command" ? `/${label}` : label} detail={`From ${packFor(m.packId) ? packTitle(packFor(m.packId)!) : m.packId}, no longer in your library`}
              menu={[{ label: `Remove from ${p.name}`, run: remove(m), focusKey: `member-remove:${p.name}:${m.packId}:${m.skillName ?? m.memberId ?? ""}` }]}><StateWord tone="warn">Unavailable</StateWord></ItemRow>
          })}
          {gone.map((item) => {
            const pack = packFor(item.packId)
            return (
              <ItemRow key={`gone:${item.packId}\n${item.name}`} name={item.name} detail={`Gone from ${pack ? packTitle(pack) : item.packId}, name still taken`} menu={[]}>
                <StateWord tone="warn">Name taken</StateWord>
                <Button variant="outline" className={SMALL} disabled={busy} aria-label={`Remove ${item.name} from ${p.name}`} data-focus-key={`member-remove:${p.name}:${item.packId}:${item.name}`} onClick={remove({ packId: item.packId, skillName: item.name })}>Remove</Button>
              </ItemRow>
            )
          })}
        </ul>
      )}
      {!empty ? <div className="mt-[18px]"><AddSkills profile={p} /></div> : null}
      <Folders profile={p} />
      {action ? <ActionSheet profile={p} action={action} onClose={() => setAction(null)} /> : null}
    </div>
  )
}

const Kind = ({ children }: { children: string }) => <span className="shrink-0 text-[13px] text-muted-foreground">{children}</span>

// A lighter name says the agents cannot use it, as in the Library. `active` keeps the name dark, also while Packdeck cannot
// tell, as for a part whose yes could not be read.
function ItemRow({ name, active = false, detail, wrapDetail, clash, omission, onOpen, focusKey, menu, children }: { name: string; active?: boolean; detail?: React.ReactNode; wrapDetail?: boolean; clash?: string; omission?: SkillOmission; onOpen?: () => void; focusKey?: string; menu: RowMenu; children?: React.ReactNode }) {
  const { state } = usePanel()
  const words = (
    <>
      <span className="flex items-center gap-2.5"><span className={`truncate ${active ? "font-semibold" : "text-muted-foreground"}`}>{name}</span>{clash ? <StateWord tone="warn">{clash}</StateWord> : null}</span>
      <span className={`block text-[13px] text-muted-foreground ${wrapDetail ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate"}`}>{detail}</span>
      {omission ? (
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <span className="text-warning-foreground">{omission.all ? "Left out" : `Left out for ${agentList(omission.missing)}`}</span>
          {omissionReason(omission)}
        </span>
      ) : null}
    </>
  )
  return (
    <li className="relative flex min-h-[52px] items-center gap-3.5 rounded-lg px-2.5 py-1.5 transition-colors duration-120 hover:bg-muted hover:[--control:var(--background)]">
      {onOpen ? (
        <button type="button" data-focus-key={focusKey} onClick={onOpen} title={name}
          className="min-w-0 flex-1 cursor-pointer text-left outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-ring">{words}</button>
      ) : <div className="min-w-0 flex-1">{words}</div>}
      <div className="relative z-[1] flex shrink-0 items-center gap-3">
        {children}
        {menu.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`More for ${name}`} />}><EllipsisIcon /></DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={4} className={`${MENU} w-auto max-w-[340px] min-w-[220px]`}>
              {menu.map((item) => <DropdownMenuItem key={item.label} className={`${MENU_ITEM} h-auto min-h-9 [overflow-wrap:anywhere]`} disabled={state.busy} data-focus-key={item.focusKey} onClick={item.run}>{item.label}</DropdownMenuItem>)}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </li>
  )
}

function SkillRow({ name, packId, relativePath, studioKey, item, focusKey, clash, off, has, omission, menu }: { omission?: SkillOmission; name: string; packId: string; relativePath?: string; studioKey?: string; item?: CatalogSkill; focusKey: string; clash?: string; off: boolean; has?: Set<string>; menu: RowMenu }) {
  const { state, agents, actions } = usePanel()
  const description = useDescription(packId, name, relativePath, studioKey)
  const { reached } = agentReach(agents)
  const isOn = Boolean(item?.isOn)
  const kept = item?.installed && keptByLink(item.installed)
  const idle = !item?.installed && Boolean(off || omission?.all)
  return (
    <ItemRow name={name} active={isOn && !idle} detail={description} clash={clash} omission={omission} focusKey={focusKey} menu={menu} onOpen={() => actions.openReader(packId, name, relativePath, undefined, studioKey)}>
      {!omission?.all ? <span className="flex w-[90px] justify-end max-[560px]:hidden"><AgentStack agents={omission ? reached.filter((agent) => !omission.missing.includes(agent.id)) : reached} off={off} has={has} /></span> : null}
      {item && (item.canToggle || !item.installed || kept) ? (
        <PanelSwitch checked={isOn} allowedOnly={isOn && idle} label={kept ? `Turn off ${name}. ${kept.detail}` : switchLabel(`Turn ${isOn ? "off" : "on"} ${name}`, item.copies, item.packId, item.reach)} focusKey={`profile-skill-switch:${item.key}`} disabled={state.busy}
          onChange={() => (item.installed ? actions.toggleInstalled(item.packId, item.installed.relativePath, !isOn) : actions.toggleSkill(item.packId, item.name, item.relativePath))} />
      ) : null}
    </ItemRow>
  )
}

function CodeRow({ name, off, detail, part, status, clash, onOpen, menu }: { name: string; off: boolean; detail: string; part?: PartItem; status?: string; clash?: string; onOpen: () => void; menu: RowMenu }) {
  const now = part?.status ?? status
  const waits = now === "needs-yes" || now === "changed"
  return (
    <ItemRow name={name} active={!off && (now === "allowed" || now === "unread")} detail={part?.refused ?? detail} clash={clash} onOpen={onOpen} menu={menu}>
      {now === "refused" ? <StateWord tone="bad">Refused</StateWord>
        : waits ? <><StateWord tone="warn">{now === "changed" ? "Changed" : "Needs your yes"}</StateWord><Button variant="outline" className={SMALL} aria-label={`Review ${name}`} onClick={onOpen}>Review</Button></>
        : now === "unread" ? <StateWord tone="warn">{APPROVAL_UNREAD}</StateWord>
        : now === "allowed" ? <StateWord tone="ok">Allowed</StateWord> : null}
    </ItemRow>
  )
}

function AddSkills({ profile: p, lead }: { profile: Profile; lead?: boolean }) {
  const { state, set, run, packs, actions } = usePanel()
  const [picker, setPicker] = React.useState("")
  const available = packs.filter((pack) => !pack.libraryOnly)
  const picked = available.find((pack) => pack.id === picker)
  return (
    <Popover.Root>
      <Popover.Trigger render={<Button variant={lead ? "brand" : "outline"} className={MEDIUM} data-focus-key="profile-add-skills" />}><PlusIcon data-icon="inline-start" />Add skills</Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align="start" className="z-50">
          <Popover.Popup aria-label="Add skills to profile" className="flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2 rounded-xl bg-popover p-3 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 outline-none">
            <NativeSelect aria-label="Pack to add from" value={picked?.id ?? ""} onChange={(event) => setPicker(event.target.value)}>
              <NativeSelectOption value="">Choose a pack</NativeSelectOption>
              {available.map((pack) => <NativeSelectOption key={pack.id} value={pack.id}>{packTitle(pack)}</NativeSelectOption>)}
            </NativeSelect>
            {picked ? (
              <div className="flex max-h-56 flex-col gap-1 overflow-auto">
                <Button variant="outline" className={SMALL} disabled={state.busy || p.members.some((member) => isWholePackMember(member) && member.packId === picked.id)} onClick={() => void run(() => request("packdeck.profile.add", { name: p.name, pack: picked.id }), `Adding ${packTitle(picked)} to ${p.name}`)}>Add whole pack</Button>
                {picked.skills.map((skill) => <Button key={skill.relativePath ?? skill.name} variant="ghost" className={`${SMALL} justify-start font-normal`} disabled={state.busy || p.members.some((member) => isSkillMember(member) && member.packId === picked.id && (!member.skillName || member.skillName === skill.name))} onClick={() => void run(() => request("packdeck.profile.add", { name: p.name, pack: picked.id, skill: skill.name, ...(skill.relativePath ? { relativePath: skill.relativePath } : {}) }), `Adding ${skill.name} to ${p.name}`)}><span className="truncate">{skill.name}</span></Button>)}
              </div>
            ) : null}
            <Button variant="ghost" className={`${SMALL} justify-start text-muted-foreground`} onClick={() => actions.pickFor(p.name)}><LibraryIcon data-icon="inline-start" />Browse the library</Button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

function Folders({ profile: p }: { profile: Profile }) {
  const { state, set, run, bindings, bindingsError } = usePanel()
  const [folder, setFolder] = React.useState("")
  const busy = state.busy
  const bound = bindings.filter((item) => item.profile === p.name)
  const bind = (event: React.FormEvent) => {
    event.preventDefault()
    const directory = folder.trim()
    if (!directory) return
    void run(async () => {
      const result = await request("packdeck.bindings.set", { profile: p.name, directory }) as { previousProfile?: string | null; binding?: { directory: string } }
      setFolder("")
      return { effects: [result.previousProfile ? `Rebound ${result.binding?.directory ?? directory} from ${result.previousProfile} to ${p.name}.` : `Bound ${result.binding?.directory ?? directory} to ${p.name}.`] }
    }, `Binding folder to ${p.name}`)
  }
  return (
    <section data-testid="profile-folder-bindings">
      <Fold title={bound.length ? `Used in ${count(bound.length, "project folder")}` : "Use this profile in a project folder"} open={Boolean(bindingsError)}>
        <p>Pick a folder, then run <b className="font-semibold text-foreground">packdeck use</b> there to switch to {p.name}. Nothing is written in the folder.</p>
        {bindingsError ? <Refusal>{bindingsError}</Refusal> : null}
        {bound.length ? (
          <ul className="list-none p-0" aria-label={`Bound folders for ${p.name}`}>
            {bound.map((binding) => (
              <li key={binding.directory} className="flex items-center gap-2">
                <FolderIcon className="size-4 shrink-0" />
                <span className="min-w-0 flex-1 text-foreground [overflow-wrap:anywhere]">{binding.directory}</span>
                {!binding.exists ? <Badge variant="warning">Missing folder</Badge> : null}
                <Button variant="ghost" size="icon-sm" data-focus-key={`binding-remove:${binding.directory}`} aria-label={`Unbind ${binding.directory}`} disabled={busy}
                  onClick={() => void run(() => request("packdeck.bindings.remove", { directory: binding.directory }), `Unbinding ${binding.directory}`)}><XIcon /></Button>
              </li>
            ))}
          </ul>
        ) : null}
        <form className="flex flex-wrap items-center gap-2" onSubmit={bind}>
          <Input className="h-[30px] flex-[1_1_220px] text-[13px]" placeholder="/path/to/project" aria-label={`Directory to bind to ${p.name}`} value={folder} onChange={(event) => setFolder(event.target.value)} />
          {window.packdeckPickDirectory ? (
            <Button type="button" variant="outline" className={SMALL} disabled={busy}
              onClick={() => void window.packdeckPickDirectory?.(folder).then((picked) => { if (picked) setFolder(picked) }).catch((error) => set({ error: error instanceof Error ? error.message : String(error) }))}>
              <FolderIcon data-icon="inline-start" />Choose folder
            </Button>
          ) : null}
          <Button type="submit" variant="outline" className={SMALL} disabled={busy || !folder.trim()}>Bind folder</Button>
        </form>
      </Fold>
    </section>
  )
}

function ActionSheet({ profile: p, action, onClose }: { profile: Profile; action: "rename" | "duplicate" | "delete"; onClose: () => void }) {
  const { state, set, run, bindings } = usePanel()
  const [name, setName] = React.useState(action === "duplicate" ? `${p.name} copy` : p.name)
  const bound = bindings.filter((item) => item.profile === p.name).length
  const blocked = p.on && action !== "duplicate"
  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    const nextName = name.trim()
    void run(async () => {
      if (action === "delete") {
        await request("packdeck.profile.delete", { name: p.name })
        set({ selected: "", target: "", profileOpen: "" })
      } else {
        await request(`packdeck.profile.${action}`, { name: p.name, nextName })
        set({ selected: nextName, target: nextName, profileOpen: nextName })
      }
      onClose()
    }, `${action === "delete" ? "Deleting" : action === "rename" ? "Renaming" : "Duplicating"} ${p.name}`)
  }
  return (
    <Sheet title={action === "delete" ? `Delete ${p.name}?` : action === "rename" ? `Rename ${p.name}` : `Duplicate ${p.name}`} busy={acting(state)} onClose={onClose}
      description={action === "delete" ? `Its packs remain in the library.${bound ? ` ${count(bound, "folder binding")} will be removed.` : ""}` : undefined}>
      <form onSubmit={submit}>
        {action !== "delete" ? <Input autoFocus className="mt-3.5 h-9" aria-label={action === "rename" ? "New profile name" : "Name of copy"} value={name} onChange={(event) => setName(event.target.value)} /> : null}
        {blocked ? <p className="mt-3 text-[13px] text-muted-foreground">Turn this profile off first; this action does not change agent settings.</p> : null}
        {state.error ? <Refusal>{state.error}</Refusal> : null}
        <SheetEnd>
          <Button type="button" variant="outline" className={MEDIUM} disabled={acting(state)} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant={action === "delete" ? "destructive" : "brand"} className={MEDIUM} disabled={state.busy || blocked || (action !== "delete" && !name.trim())}>{action === "delete" ? "Confirm delete" : action === "rename" ? "Save name" : "Create copy"}</Button>
        </SheetEnd>
      </form>
    </Sheet>
  )
}
