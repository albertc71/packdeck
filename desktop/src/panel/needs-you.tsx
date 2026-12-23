// Needs you: the one list of what waits for the person, and the dialog that settles two versions of one skill.
import * as React from "react"

import { GitCompareIcon, RefreshCwIcon, ShieldCheckIcon, TriangleAlertIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import { DedupeDetails } from "./dedupe-details"
import { clashChoice, type Need } from "./home-model"
import { ReloadSteps, Refusal, Sheet, SheetEnd, SheetRow, SMALL } from "./home-parts"
import { isWholePackMember, type Clash } from "./model"
import { applyChecked, useDescription, usePanel, viewOn } from "./panel-state"

const ICONS = { clash: TriangleAlertIcon, approval: ShieldCheckIcon, duplicates: GitCompareIcon, reload: RefreshCwIcon }

export function NeedsYou() {
  const { state, set, needs, actions } = usePanel()
  const [open, setOpen] = React.useState("")
  const [clash, setClash] = React.useState<Clash | null>(null)
  if (!needs.length) return null
  const review = (need: Extract<Need, { kind: "approval" }>) => {
    const part = need.parts.find((item) => item.id && (item.kind === "hook" || item.kind === "server"))
    if (!part || !viewOn(state.data, "inspector")) actions.go("skills", "all", part?.kind === "server" ? "mcp" : "hooks")
    else if (part.kind === "hook") actions.openHookInspector(part.id!)
    else actions.openMcpInspector(part.id!)
  }
  const button = (need: Need) => {
    if (need.kind === "clash") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={`Choose a version of ${need.clash.name}`}
      onClick={() => ((need.clash.kind ?? "skill") === "skill" ? setClash(need.clash) : actions.openProfile(need.clash.profiles[0]))}>Choose</Button>
    if (need.kind === "approval") return <Button variant="outline" className={SMALL} data-focus-key={need.id} aria-label={`Review ${need.title}`} onClick={() => review(need)}>Review</Button>
    if (need.kind === "duplicates") return <Button variant="outline" className={SMALL} data-focus-key="dedupe-details-toggle" aria-label="Show duplicates" aria-expanded={open === need.id} onClick={() => setOpen(open === need.id ? "" : need.id)}>{open === need.id ? "Hide" : "Show"}</Button>
    return open === need.id
      ? <Button variant="outline" className={SMALL} data-focus-key="reload-steps" onClick={() => { setOpen(""); set({ reload: [] }) }}>Done</Button>
      : <Button variant="outline" className={SMALL} data-focus-key="reload-steps" aria-label="Show how to tell your agents" onClick={() => setOpen(need.id)}>Show how</Button>
  }
  return (
    <>
      <ul aria-label="Needs you" className="mb-7 list-none divide-y overflow-hidden rounded-xl border bg-card p-0">
        {needs.map((need) => {
          const Icon = ICONS[need.kind]
          return (
            <li key={need.id} data-need={need.kind} className="flex flex-wrap items-center gap-3 py-[11px] pr-3 pl-3.5">
              <span className={`grid size-[30px] shrink-0 place-items-center rounded-[9px] ${need.kind === "reload" ? "bg-brand-soft text-brand-foreground" : "bg-warning-soft text-warning-foreground"}`}><Icon className="size-4" /></span>
              <p className="min-w-[150px] flex-1 font-medium [overflow-wrap:anywhere]">{need.title}{need.detail ? <span className="block text-[13px] font-normal text-muted-foreground">{need.detail}</span> : null}</p>
              {button(need)}
              {open === need.id && need.kind === "reload" ? <div className="basis-full pb-1 pl-[42px]"><ReloadSteps steps={need.steps} /></div> : null}
              {open === need.id && need.kind === "duplicates" ? <div className="basis-full pb-1 pl-[42px]"><DedupeDetails /></div> : null}
            </li>
          )
        })}
      </ul>
      {clash ? <ClashDialog clash={clash} onClose={() => setClash(null)} /> : null}
    </>
  )
}

function ClashDialog({ clash, onClose }: { clash: Clash; onClose: () => void }) {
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
  const held = clash.profiles.find((name) => profiles.find((item) => item.name === name)?.members.some((member) => isWholePackMember(member) && holdsOtherParts(member.packId)))
  return (
    <Sheet title={`Which ${clash.name} should your agents use?`} onClose={onClose} busy={state.busy}>
      <ul className="mt-3.5 list-none p-0">
        {versions.map(({ name, skill }) => {
          const choice = clashChoice(name, clash, profiles, packFor, holdsOtherParts)
          return (
            <SheetRow key={name} title={`From ${name}`} detail={<Said pack={skill.packId} name={skill.name} relativePath={skill.relativePath} studioKey={skill.studioKey} />}>
              {choice.open
                ? <Button variant="outline" className={SMALL} aria-label={`Open ${choice.open} to use the one from ${name}`} onClick={() => { onClose(); actions.openProfile(choice.open!) }}>Open {choice.open}</Button>
                : <Button variant="outline" className={SMALL} aria-label={`Use the one from ${name}`} disabled={state.busy} onClick={() => void run(async () => {
                    setRefused("")
                    const result = await applyChecked({ operations: choice.operations }).catch((error: unknown) => {
                      setRefused((error as Error)?.message || String(error))
                      throw error
                    })
                    onClose()
                    return result
                  }, `Using ${clash.name} from ${name}`, { text: `Agents now use the one from ${name}` })}>Use this</Button>}
            </SheetRow>
          )
        })}
      </ul>
      {refused ? <Refusal>{refused}</Refusal> : null}
      <p className="mt-2 text-[13px] text-muted-foreground">
        The other one leaves its profile. Its files stay in your library.
        {held ? ` ${held} holds its version inside a whole pack that also brings hooks, tool servers, subagents or commands, so you change it there.` : ""}
      </p>
      <SheetEnd><Button variant="outline" className="h-9 rounded-[9px] px-3.5" disabled={state.busy} onClick={onClose}>Decide later</Button></SheetEnd>
    </Sheet>
  )
}

function Said({ pack, name, relativePath, studioKey }: { pack: string; name: string; relativePath?: string; studioKey?: string }) {
  return <span className="line-clamp-2">{useDescription(pack, name, relativePath, studioKey) ?? ""}</span>
}
