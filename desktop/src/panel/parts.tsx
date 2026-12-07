// Small pieces the panel's screens share, all drawn from the design system.
import * as React from "react"

import { LayersIcon, LibraryIcon, LinkIcon, PlusIcon, ScanLineIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Item } from "@/components/ui/item"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

import { type Pack } from "./model"
import { usePanel } from "./panel-state"

// A section's small upper-case heading, such as "Whole packs".
export function Cap({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return <div className={`text-[10.5px] font-semibold tracking-[.06em] text-muted-foreground uppercase ${className}`}>{children}</div>
}

export function PackBadge({ pack }: { pack: Pack }) {
  if (pack.id.startsWith("installed:")) return null
  if (pack.libraryOnly) return <Badge variant="secondary">Library-only</Badge>
  if (pack.builtWithAi) return <Badge variant="brand">Built with AI</Badge>
  if (pack.commit) return <Badge variant="secondary" className="font-mono text-[10.5px]">@{pack.commit.slice(0, 7)}</Badge>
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
// A brand note is the Library's Add to line.
export function Note({ children, brand = false }: { children: React.ReactNode; brand?: boolean }) {
  return <div className={`note flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-xs text-sidebar-foreground [&_svg]:size-3.5 ${brand ? "target bg-brand-soft" : "bg-muted"}`}>{children}</div>
}

// Switches are native buttons, as before the design system, so a busy panel disables them like its other buttons.
export function PanelSwitch({ checked, label, disabled, onChange }: { checked: boolean; label: string; disabled?: boolean; onChange: () => void }) {
  return <Switch nativeButton render={<button type="button" />} checked={checked} aria-label={label} disabled={disabled} onCheckedChange={() => onChange()} />
}

// The left pane of Profiles and Library: a head with its controls over the rows.
export function ListPane({ head, children }: { head: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="list flex min-h-0 w-[290px] shrink-0 flex-col border-r bg-surface max-[900px]:w-[236px]">
      <div className="list-head flex flex-col gap-2 border-b px-3 py-2.5">{head}</div>
      {children}
    </div>
  )
}

// shows names the rows on screen: rows for another view, search or filter are a new list that starts at the top,
// while picking a row keeps the list where it was scrolled.
export function Rows({ label, shows, children }: { label: string; shows: string; children: React.ReactNode }) {
  return <ul key={shows} aria-label={label} className="rows m-0 flex min-h-0 flex-1 list-none flex-col gap-0.5 overflow-auto p-1.5">{children}</ul>
}

export function Row({ selected, title, sub, icon, focusKey, disabled, onSelect, children }: {
  selected: boolean; title: string; sub: string; icon?: React.ReactNode; focusKey: string; disabled: boolean; onSelect: () => void; children?: React.ReactNode
}) {
  return (
    <Item
      render={<li />}
      size="xs"
      className={`flex-nowrap gap-2 py-0 pr-2.5 pl-0 hover:bg-muted ${selected ? "selected border-border bg-card hover:bg-card" : ""}`}
    >
      <button
        type="button"
        className="row-main flex min-w-0 flex-1 flex-col items-start rounded-lg py-2 pl-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-foreground/25 disabled:cursor-not-allowed"
        aria-current={selected ? "true" : undefined}
        data-focus-key={focusKey}
        disabled={disabled}
        onClick={onSelect}
      >
        <span className="flex max-w-full min-w-0 items-center gap-1.5">
          {icon}
          <b className="max-w-full truncate font-semibold">{title}</b>
        </span>
        <span className="sub max-w-full truncate text-xs text-muted-foreground">{sub}</span>
      </button>
      {children}
    </Item>
  )
}

export function EmptyView({ kind }: { kind: "profiles" | "library" }) {
  const { state, packs, actions } = usePanel()
  const library = kind === "library", busy = state.busy
  const first = <Button variant="outline" disabled={busy} onClick={actions.startCreate}>Create first profile</Button>
  return (
    <Empty className="m-auto max-w-[380px] flex-none">
      <EmptyHeader>
        <EmptyMedia variant="icon" className="size-11 rounded-xl bg-brand-soft text-brand-foreground [&_svg:not([class*='size-'])]:size-[22px]">
          {library ? <LibraryIcon /> : <LayersIcon />}
        </EmptyMedia>
        <EmptyTitle className="text-[15px] font-semibold">{library ? "Your library is empty" : "No profiles yet"}</EmptyTitle>
        <EmptyDescription>
          {library ? "Add a GitHub link or a folder, or scan the skills your agents already have." : packs.length ? "Create a profile to stack whole packs or single skills." : "Add a pack to your library, then build a profile from its skills."}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent className="flex-row flex-wrap justify-center">
        {!library && packs.length ? (
          <Button disabled={busy} onClick={actions.startCreate}><PlusIcon data-icon="inline-start" />Create first profile</Button>
        ) : (
          <Button disabled={busy} onClick={actions.startAdd}><LinkIcon data-icon="inline-start" />Add from link</Button>
        )}
        <Button variant="outline" disabled={busy} onClick={actions.scan}><ScanLineIcon data-icon="inline-start" />Scan installed skills</Button>
        {!library && !packs.length ? first : null}
      </EmptyContent>
    </Empty>
  )
}
