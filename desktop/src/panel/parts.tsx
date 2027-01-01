// Small pieces the panel's screens share, all drawn from the design system.
import * as React from "react"

import { AgentImage } from "@/components/harness-icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Item } from "@/components/ui/item"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import { ACTIVE_UNKNOWN } from "./hub-shared"
import { agentList, count, sharedSwitchText, skillIn, type Pack } from "./model"
import { LIBRARY_AGENTS, type Reached } from "./skill-switches"

// What the plugin list's check found for an Agent step: its picture, each folder it reads, how to reload it and the
// skills found there. Both change cards show it, so Apply never binds folders or skills the person did not see.
export type AgentStep = { record: { name: string; manifest?: { reload: string } }; roots?: string[]; logo?: string; writeLogo?: boolean; folders?: { kind: string; path: string }[]; skills?: Array<{ name: string; folder: string }> }
export function AgentStepDetail({ agent, children }: { agent: AgentStep; children?: React.ReactNode }) {
  if (!agent.folders && !(agent.writeLogo && !agent.roots)) return null
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <AgentImage name={agent.record.name} logo={agent.logo} className="size-7" />
        {children}
      </div>
      {agent.folders?.map(({ kind, path }) => <div key={path}>
        <b className="font-semibold">{kind}</b>
        <div className="font-mono text-xs text-muted-foreground">{path}</div>
      </div>)}
      {agent.folders ? <span className="text-muted-foreground">Skill switches move folders to quarantine. Reload: {agent.record.manifest?.reload}</span> : null}
      {agent.skills?.length ? <ul className="list-disc pl-4">{agent.skills.map((skill) => <li key={skill.folder} title={skill.folder}>{skill.name}</li>)}</ul> : null}
    </div>
  )
}

// A section's small upper-case heading, such as "Whole packs".
export function Cap({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`text-xs font-semibold tracking-[.06em] text-muted-foreground uppercase ${className}`}>{children}</div>
}

export const builtLabel = (built: { localCopy?: boolean }) => built.localCopy ? "Local copy" : "Built with AI"

export function builtTitle(built: NonNullable<Pack["builtWithAi"]>): string {
  if (built.localCopy) return "Copied locally by Packdeck without AI changes"
  const last = built.improvedFrom ? built.aiSends?.[0] : undefined
  const prompt = `Written using Packdeck's ${built.prompt} prompt, version ${built.promptVersion}`
  if (last) return `${prompt} · ${last.route}${last.model ? ` · ${last.model}` : ""} · Request SHA-256 ${last.requestSha256}`
  return built.requestSha256 ? `${prompt} · Pasted reply · Request SHA-256 ${built.requestSha256}` : prompt
}

export function PackBadge({ pack }: { pack: Pack }) {
  if (pack.id.startsWith("installed:")) return null
  if (pack.libraryOnly) return <Badge variant="secondary">Library-only</Badge>
  if (pack.builtWithAi) return <Badge variant="brand" title={builtTitle(pack.builtWithAi)}>{builtLabel(pack.builtWithAi)}</Badge>
  if (pack.commit) return <Badge variant="secondary" className="font-mono">@{pack.commit.slice(0, 7)}</Badge>
  return <Badge variant="secondary">Local</Badge>
}

// A button that shows only an icon: its name is its label and its tooltip.
export function IconButton({ label, size = "icon", children, ...props }: Omit<React.ComponentProps<typeof Button>, "size"> & { label: string; size?: "icon" | "icon-xs" | "icon-sm" }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="outline" size={size} aria-label={label} {...props} />}>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}

// A muted line of information inside a pane, such as "No packs or skills in this profile yet."
export function Note({ children, brand = false }: { children: React.ReactNode; brand?: boolean }) {
  return <div className={`note flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-xs text-sidebar-foreground [&_svg]:size-3.5 ${brand ? "target bg-brand-soft" : "bg-muted"}`}>{children}</div>
}

const agentsIn = (reach: Reached[]) => LIBRARY_AGENTS.filter((agent) => reach.some((where) => where.agents.includes(agent)))

// Shown beside a library skill's main switch when the switch reaches more than this copy, whether or not the rest is
// selected or shown: the other copies of its name in its pack, and other skills that agents switching by name or folder
// switch with it, which are in other packs unless a folder shares its name with one in this pack.
export function SharedSwitchBadge({ pack, name, copies, reach = [], className = "" }: { pack: string; name: string; copies: number; reach?: Reached[]; className?: string }) {
  const text = sharedSwitchText(pack, copies, reach)
  if (!text) return null
  const title = [
    copies > 1 ? `This switch turns all ${copies} copies of ${name} in this pack on or off together.` : "",
    reach.length ? `It also switches ${reach.map((where) => `${skillIn(where)} for ${agentList(where.agents)}`).join("; ")}, which switch by skill name or folder.` : "",
  ]
  return <Badge variant="warning" className={`shrink-0 ${className}`} title={title.filter(Boolean).join(" ")}>{text}</Badge>
}

export const switchLabel = (label: string, copies: number, pack = "", reach: Reached[] = []) => {
  const names = [...new Set(reach.map((where) => where.name))]
  const packs = [...new Set(reach.map((where) => where.packId))]
  const reached = reach.length === 1 ? skillIn(reach[0]!)
    : names.length === 1 && !packs.includes(pack) ? `${names[0]} in ${count(packs.length, "other pack")}`
    : count(reach.length, "other skill")
  return [label, copies > 1 ? `all ${copies} copies in this pack` : "", reach.length ? `also ${reached} for ${agentList(agentsIn(reach))}` : ""]
    .filter(Boolean).join(", ")
}

// What a row says about its item in place of a switch, or beside one, such as "Needs your yes".
const TONE = { warn: "text-warning-foreground", ok: "text-success-foreground", bad: "text-destructive-foreground", plain: "text-muted-foreground" }
export function StateWord({ tone, title, className = "", children }: { tone: keyof typeof TONE; title?: string; className?: string; children: React.ReactNode }) {
  return <span data-slot="state-word" title={title} className={`shrink-0 truncate text-[13px] ${TONE[tone]} ${className}`}>{children}</span>
}

// Switches are native buttons, as before the design system, so a busy panel disables them like its other buttons.
export function PanelSwitch({ checked, label, disabled, onChange, focusKey, allowedOnly, profilesUnread }: { checked: boolean; label: string; disabled?: boolean; onChange: () => void; focusKey?: string; allowedOnly?: boolean; profilesUnread?: boolean }) {
  return <Switch idle={allowedOnly} nativeButton render={<button type="button" />} checked={checked} aria-label={label} title={allowedOnly ? `${label}. Allowed in profiles${profilesUnread ? `. ${ACTIVE_UNKNOWN}` : "; not currently active."}` : undefined} data-focus-key={focusKey} disabled={disabled} onCheckedChange={() => onChange()} />
}

// The left pane of a screen: a head with its controls over the rows.
export function ListPane({ head, children }: { head: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="list flex min-h-0 w-[290px] shrink-0 flex-col border-r bg-surface max-[1000px]:w-[236px] max-[680px]:w-[38%]">
      <div className="list-head flex flex-col gap-2 border-b px-3 py-2.5">{head}</div>
      {children}
    </div>
  )
}

// shows names the rows on screen: rows for another view, search or filter are a new list that starts at the top,
// while picking a row keeps the list where it was scrolled.
export function Rows({ label, shows, children }: { label: string; shows: string; children: React.ReactNode }) {
  return <ul key={shows} aria-label={label} className="rows m-0 flex min-h-0 flex-1 list-none flex-col gap-1 overflow-auto p-2">{children}</ul>
}

export function Row({ selected, title, sub, icon, focusKey, disabled = false, onSelect, children }: {
  selected: boolean; title: string; sub: string; icon?: React.ReactNode; focusKey: string; disabled?: boolean; onSelect: () => void; children?: React.ReactNode
}) {
  return (
    <Item
      render={<li />}
      size="xs"
      className={`flex-nowrap gap-2 py-0 pr-2.5 pl-0 ${selected ? "selected border-brand-border bg-brand-soft" : "hover:bg-muted"}`}
    >
      <button
        type="button"
        className="row-main flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-lg py-2.5 pl-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-not-allowed"
        title={title + " · " + sub}
        aria-current={selected ? "true" : undefined}
        data-focus-key={focusKey}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className="flex max-w-full min-w-0 items-center gap-1.5">
          {icon}
          <b className={`min-w-0 truncate font-semibold ${selected ? "text-brand-foreground" : ""}`}>{title}</b>
        </span>
        <span className="sub max-w-full truncate text-xs text-muted-foreground">{sub}</span>
      </button>
      {children}
    </Item>
  )
}
