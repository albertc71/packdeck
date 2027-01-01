// Needs you: the one list of what waits for the person, and the dialog that settles a skill that two profiles hold.
import * as React from "react"

import { BotIcon, ChevronDownIcon, GitCompareIcon, RefreshCwIcon, ShieldCheckIcon, TriangleAlertIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import { DedupeDetails } from "./dedupe-details"
import { HealthDetails } from "./health-details"
import { clashChoice, nameList, type ClashNeed, type Need } from "./home-model"
import { ReloadSteps, Refusal, Sheet, SheetEnd, SheetRow, SMALL } from "./home-parts"
import { isWholePackMember, packTitle } from "./model"
import { acting, applyChecked, useDescription, usePanel, viewOn } from "./panel-state"

const ICONS = { clash: TriangleAlertIcon, approval: ShieldCheckIcon, staged: BotIcon, duplicates: GitCompareIcon, reload: RefreshCwIcon, unseen: TriangleAlertIcon, secret: ShieldCheckIcon, clipped: TriangleAlertIcon, unread: TriangleAlertIcon, unchecked: TriangleAlertIcon }
type Row = Exclude<Need, { kind: "smaller" }>
type Unfolding = Exclude<Row, { kind: "clash" | "approval" | "staged" | "unchecked" }>

export function NeedsYou() {
  const { state, set, needs, actions } = usePanel()
  const [open, setOpen] = React.useState("")
  const [folded, setFolded] = React.useState(true)
  const [clash, setClash] = React.useState<ClashNeed | null>(null)
  if (!needs.length) return null
  const review = (need: Extract<Need, { kind: "approval" }>) => {
    const part = need.parts.find((item) => item.id && (item.kind === "hook" || item.kind === "server"))
    if (!part || !viewOn(state.data, "inspector")) actions.go("skills", "all", part?.kind === "server" ? "mcp" : "hooks")
    else if (part.kind === "hook") actions.openHookInspector(part.id!)
    else actions.openMcpInspector(part.id!)
  }
  const again = (need: Row) => need.kind === "unchecked" || (need.kind === "unread" && need.files.length === 1)
  const serverPage = (need: Row) => (need.kind === "secret" && need.servers.length === 1 && need.servers[0].id && viewOn(state.data, "inspector") ? need.servers[0] : undefined)
  // A row left with one file or tool server after a refresh gets a button that acts at once. Details that were open then
  // close, since no Hide is left.
  const unfolds = (need: Row): need is Unfolding => need.kind !== "clash" && need.kind !== "approval" && need.kind !== "staged" && !again(need) && !serverPage(need)
  const button = (need: Row) => {
    const server = serverPage(need)
    if (need.kind === "clash") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={need.versions === 1 ? `Choose which profile keeps ${need.clash.name}` : `Choose a version of ${need.clash.name}`}
      onClick={() => ((need.clash.kind ?? "skill") === "skill" ? setClash(need) : actions.openProfile(need.clash.profiles[0]))}>Choose</Button>
    if (need.kind === "approval") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={`Review ${need.title}`} onClick={() => review(need)}>Review</Button>
    if (need.kind === "staged") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={need.label} onClick={actions.reviewStaged}>Review</Button>
    if (need.kind === "duplicates") return <Button variant="outline" className={SMALL} data-focus-key="dedupe-details-toggle" aria-label="Show duplicates" aria-expanded={open === need.id} onClick={() => setOpen(open === need.id ? "" : need.id)}>{open === need.id ? "Hide" : "Show"}</Button>
    if (again(need)) return <Button variant="outline" className={SMALL} data-focus-key={need.id} disabled={state.busy} onClick={actions.refresh}>Check again</Button>
    if (server) return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={`Open the ${server.server} tool server`} onClick={() => actions.openMcpInspector(server.id!, "config")}>Open</Button>
    if (need.kind !== "reload") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={`Show details: ${need.title}`} aria-expanded={open === need.id} onClick={() => setOpen(open === need.id ? "" : need.id)}>{open === need.id ? "Hide" : "Show"}</Button>
    return open === need.id
      ? <Button variant="outline" className={SMALL} data-focus-key="reload-steps" onClick={() => { setOpen(""); set({ reload: [] }) }}>Done</Button>
      : <Button variant="outline" className={SMALL} data-focus-key="reload-steps" aria-label="Show how to tell your agents" onClick={() => setOpen(need.id)}>Show how</Button>
  }
  const row = (need: Row) => {
    const Icon = ICONS[need.kind]
    return (
      <li key={need.id} data-need={need.kind} className="flex flex-wrap items-center gap-3 py-[11px] pr-3 pl-3.5">
        <span className={`grid size-[30px] shrink-0 place-items-center rounded-[9px] ${need.kind === "reload" ? "bg-brand-soft text-brand-foreground" : "bg-warning-soft text-warning-foreground"}`}><Icon className="size-4" /></span>
        <p className="min-w-[150px] flex-1 font-medium [overflow-wrap:anywhere]">{need.title}{need.detail ? <span className="block text-[13px] font-normal text-muted-foreground">{need.detail}</span> : null}</p>
        {button(need)}
        {open === need.id && unfolds(need) ? (
          <div className="basis-full pb-1 pl-[42px]">
            {need.kind === "reload" ? <ReloadSteps steps={need.steps} /> : need.kind === "duplicates" ? <DedupeDetails /> : <HealthDetails need={need} />}
          </div>
        ) : null}
      </li>
    )
  }
  return (
    <>
      <ul aria-label="Needs you" className="mb-7 list-none divide-y overflow-hidden rounded-xl border bg-card p-0">
        {needs.map((need) => need.kind === "smaller" ? (
          <React.Fragment key={need.id}>
            <li data-need={need.kind}>
              <button type="button" data-focus-key={need.id} aria-expanded={!folded} onClick={() => setFolded(!folded)}
                className="flex w-full items-center gap-3 py-[13px] pr-[18px] pl-3.5 text-left font-medium transition-colors outline-none hover:bg-surface focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset">
                <span className="flex-1">{need.title}</span>
                <ChevronDownIcon className={`size-4 text-muted-foreground transition-transform ${folded ? "" : "rotate-180"}`} />
              </button>
            </li>
            {folded ? null : need.rows.map(row)}
          </React.Fragment>
        ) : row(need))}
      </ul>
      {clash ? <ClashDialog need={clash} onClose={() => setClash(null)} /> : null}
    </>
  )
}

export function ClashDialog({ need: { clash, versions: different }, onClose }: { need: ClashNeed; onClose: () => void }) {
  const { state, run, profiles, packFor, memberSkills, hooks, subagents, mcpServers, commands, wantMany, generation, actions } = usePanel()
  const [refused, setRefused] = React.useState("")
  const holdsOtherParts = (packId: string) => [hooks, subagents, mcpServers, commands].some((items) => items.some((item) => item.packId === packId))
  const versions = clash.profiles.flatMap((name) => {
    const profile = profiles.find((item) => item.name === name)
    const skill = profile && memberSkills(profile).find((item) => item.name.toLowerCase() === clash.name.toLowerCase())
    return skill ? [{ name, skill }] : []
  })
  const wanted = versions.map(({ skill }) => ({ pack: skill.packId, skill: skill.name, relativePath: skill.relativePath, studioKey: skill.studioKey }))
  const key = JSON.stringify(wanted)
  React.useLayoutEffect(() => {
    wantMany(JSON.parse(key))
    return () => wantMany([])
  }, [key, generation, wantMany])
  const same = different === 1, others = clash.profiles.length > 2
  const choices = new Map(versions.map(({ name }) => [name, clashChoice(name, clash, profiles, packFor, holdsOtherParts)]))
  // The whole packs a choice takes apart, each with the profiles that hold it.
  const split = new Map<string, string[]>()
  const taken = [...choices.values()].flatMap(({ operations }) => operations.flatMap((op) => (op.op === "remove-member" && !op.skill ? [op] : [])))
  for (const name of clash.profiles) for (const id of new Set(taken.filter((op) => op.profile === `profile:${name}`).map((op) => op.pack.slice("pack:".length)))) {
    const pack = packFor(id), title = pack ? packTitle(pack) : id
    split.set(title, [...(split.get(title) ?? []), name])
  }
  const held = clash.profiles.find((name) => profiles.find((item) => item.name === name)?.members.some((member) => isWholePackMember(member) && holdsOtherParts(member.packId)))
  return (
    <Sheet title={same ? `Which profile should keep ${clash.name}?` : `Which ${clash.name} should your agents use?`} description={same ? `${nameList(clash.profiles)} hold the same skill, and your agents need it once.` : undefined} onClose={onClose} busy={acting(state)}>
      <ul className="mt-3.5 list-none p-0">
        {versions.map(({ name, skill }) => {
          const choice = choices.get(name)!
          return (
            <SheetRow key={name} title={same ? name : `From ${name}`} detail={same ? undefined : <Said pack={skill.packId} name={skill.name} relativePath={skill.relativePath} studioKey={skill.studioKey} />}>
              {choice.open
                ? <Button variant="outline" className={SMALL} aria-label={same ? `Open ${choice.open} to keep ${clash.name} in ${name}` : `Open ${choice.open} to use the one from ${name}`} onClick={() => { onClose(); actions.openProfile(choice.open!) }}>Open {choice.open}</Button>
                : <Button variant="outline" className={SMALL} aria-label={same ? `Keep ${clash.name} in ${name}` : `Use the one from ${name}`} disabled={state.busy} onClick={() => void run(async () => {
                    setRefused("")
                    const result = await applyChecked({ operations: choice.operations }).catch((error: unknown) => {
                      setRefused((error as Error)?.message || String(error))
                      throw error
                    })
                    onClose()
                    return result
                  }, same ? `Keeping ${clash.name} in ${name}` : `Using ${clash.name} from ${name}`, { text: same ? `Only ${name} holds ${clash.name} now` : `Agents now use the one from ${name}` })}>{same ? "Keep here" : "Use this"}</Button>}
            </SheetRow>
          )
        })}
      </ul>
      {refused ? <Refusal>{refused}</Refusal> : null}
      <p className="mt-2 text-[13px] text-muted-foreground">
        {same ? `It leaves the other ${others ? "profiles" : "profile"}.` : others ? "The others leave their profiles." : "The other one leaves its profile."} {same ? "Its" : others ? "Their" : "Its"} files stay in your library.
        {split.size ? ` A profile that lets go of it keeps the pack's other skills, but no longer gets new ones: ${nameList([...split].map(([title, names]) => `${title} in ${nameList(names)}`))}.` : ""}
        {held ? ` ${held} holds ${clash.name} inside a whole pack that also brings hooks, tool servers, subagents or commands, so you change it there.` : ""}
      </p>
      <SheetEnd><Button variant="outline" className="h-9 rounded-[9px] px-3.5" disabled={acting(state)} onClick={onClose}>Decide later</Button></SheetEnd>
    </Sheet>
  )
}

function Said({ pack, name, relativePath, studioKey }: { pack: string; name: string; relativePath?: string; studioKey?: string }) {
  return <span className="line-clamp-2">{useDescription(pack, name, relativePath, studioKey) ?? ""}</span>
}
