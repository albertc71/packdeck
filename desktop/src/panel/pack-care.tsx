// What a pack offers beside its items: its switch, its update, adding all of it to a profile, and taking it out of the
// library. Its heading in a grouped Library and the panel of any item in it both draw from here.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { EllipsisIcon, LibraryIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

import { ContentsSummary } from "./contents-summary"
import { MENU, MENU_ITEM, MEDIUM, Refusal, Sheet, SheetEnd, SMALL } from "./home-parts"
import { isUpdatablePack } from "./hub-shared"
import { TYPES, type LibraryKind } from "./library-model"
import { count, grokOnly, installedPackInfo, isWholePackMember, packSwitchState, packTitle, request, type Pack, type Profile } from "./model"
import { usePanel, type State } from "./panel-state"
import { PackBadge, PanelSwitch } from "./parts"

function usePackCare(p: Pack | undefined) {
  const { state, set, run, actions, installed, enabled, profiles } = usePanel()
  if (!p) return null
  const title = packTitle(p)
  const sw = packSwitchState(p, installed, enabled, profiles)
  const updatable = isUpdatablePack(p)
  const updates = state.data?.packUpdates === "on"
  return {
    title, sw, updatable, updates, busy: state.busy,
    // Grok Build's own skills and a pack kept in the library only cannot go into a profile whole.
    joins: !grokOnly(p) && !p.libraryOnly,
    toggle: () => actions.togglePack(p.id, !sw.checked),
    update: () => updates ? void run(() => request("packdeck.update", { id: p.id }), `Updating ${title}`) : actions.go("settings"),
    addTo: (profile: Profile) => void run(() => request("packdeck.profile.add", { name: profile.name, pack: p.id }), `Adding ${title} to ${profile.name}`),
    holds: (profile: Profile) => profile.members.some((m) => isWholePackMember(m) && m.packId === p.id),
    remove: () => set({ confirmPack: p.id }),
  }
}

function PackSwitch({ pack }: { pack: Pack }) {
  const care = usePackCare(pack)!
  const { sw } = care
  return sw.total > 0 ? <PanelSwitch checked={sw.checked} allowedOnly={!pack.id.startsWith("installed:") && sw.checked && sw.activeCount === 0} focusKey={`pack-switch:${pack.id}`} label={`Switch ${care.title}`} disabled={care.busy} onChange={care.toggle} /> : null
}

const UPDATES_OFF = "Pack updates are off by default. Settings has the switch."

export function PackHeading({ packId, size, kind }: { packId: string; size: number; kind: LibraryKind }) {
  const { profiles, packFor } = usePanel()
  const pack = packFor(packId)
  const care = usePackCare(pack)
  const info = pack ? installedPackInfo(pack) : null
  const noun = TYPES.find(([id]) => id === kind)![1].toLowerCase()
  const sub = [
    info ? info.compactPath : pack?.author,
    pack?.commit ? `@${pack.commit.slice(0, 7)}` : "",
    pack?.libraryOnly ? "In the library only" : "",
    count(size, noun.replace(/s$/, "")),
    care?.sw.total ? care.sw.statusText : "",
    care?.sw.systemCount ? `${care.sw.systemCount} system kept on` : "",
  ].filter(Boolean).join(" · ")
  return (
    <div className="flex h-full items-center gap-2.5 border-b px-1 pt-3">
      {info ? <HarnessIcon packId={packId} className="size-[18px] shrink-0" /> : <LibraryIcon className="size-[18px] shrink-0 text-muted-foreground" />}
      <div className="min-w-0 flex-1">
        <h2 tabIndex={-1} data-pack-heading={packId} title={care?.title ?? packId} className="truncate text-sm leading-5 font-[650] outline-none">{care?.title ?? packId}</h2>
        <p title={pack ? `${sub} · ${pack.source}` : sub} className="truncate text-[13px] leading-[18px] text-muted-foreground">{sub}</p>
      </div>
      {pack && care ? (
        <>
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="size-8 rounded-lg" aria-label={`More for ${care.title}`} title={`More for ${care.title}`} data-focus-key={`pack-menu:${packId}`} />}><EllipsisIcon /></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={MENU}>
              {care.updatable ? <DropdownMenuItem className={MENU_ITEM} disabled={care.busy} title={care.updates ? undefined : UPDATES_OFF} onClick={care.update}>{care.updates ? "Update pack" : "Enable pack updates"}</DropdownMenuItem> : null}
              {care.joins ? profiles.map((profile) => care.holds(profile)
                ? <DropdownMenuItem key={profile.name} disabled className={MENU_ITEM}><span className="truncate">{`All of it is in ${profile.name}`}</span></DropdownMenuItem>
                : <DropdownMenuItem key={profile.name} className={MENU_ITEM} disabled={care.busy} onClick={() => care.addTo(profile)}><span className="truncate">{`Add whole pack to ${profile.name}`}</span></DropdownMenuItem>) : null}
              {care.updatable || (care.joins && profiles.length) ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem className={MENU_ITEM} variant="destructive" disabled={care.busy} onClick={care.remove}>Remove pack</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <PackSwitch pack={pack} />
        </>
      ) : null}
    </div>
  )
}

// The Pack part of an item's panel.
export function PackCare({ packId }: { packId: string }) {
  const { packFor, hooks, subagents, mcpServers, commands, parts, partsError, actions } = usePanel()
  const pack = packFor(packId)
  const care = usePackCare(pack)
  if (!pack || !care) return <p>{packId}</p>
  const info = installedPackInfo(pack)
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2.5">
        <div className="min-w-0 flex-1">
          <b className="block truncate font-semibold text-foreground" title={care.title}>{care.title}</b>
          <span className="block [overflow-wrap:anywhere]" title={pack.source}>{info ? info.compactPath : `${pack.author} · ${pack.source}`}</span>
          {care.sw.total ? <span className="block">{care.sw.statusText}{care.sw.systemCount ? ` · ${care.sw.systemCount} system kept on` : ""}</span> : null}
        </div>
        <PackBadge pack={pack} />
        <PackSwitch pack={pack} />
      </div>
      {grokOnly(pack) ? <p>These are Grok Build's own skills. Packdeck turns them off in Grok's config.toml.</p> : null}
      {pack.libraryOnly ? <p>This pack stays in the library. No profile can hold it.</p> : null}
      <ContentsSummary
        label="Contents"
        focusKey={`pack-contents-toggle:${packId}`}
        skillsCount={pack.skills.length}
        hooks={hooks.filter((h) => h.packId === packId)}
        agents={subagents.filter((a) => a.packId === packId)}
        mcpServers={mcpServers.filter((m) => m.packId === packId)}
        commands={commands.filter((c) => c.packId === packId)}
        parts={parts.filter((part) => part.packId === packId)}
        partsError={partsError}
      />
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" className={SMALL} data-focus-key={`pack-open:${packId}`} onClick={() => actions.showPack(packId)}>See the whole pack</Button>
        {care.updatable ? <Button variant="outline" className={SMALL} disabled={care.busy} title={care.updates ? "Fetch an update from this pack's source" : UPDATES_OFF} data-focus-key={`pack-update:${packId}`} onClick={care.update}>{care.updates ? "Update pack" : "Enable pack updates"}</Button> : null}
        <Button variant="destructive" className={SMALL} disabled={care.busy} data-focus-key={`pack-remove:${packId}`} onClick={care.remove}>Remove pack</Button>
      </div>
    </div>
  )
}

export function RemovePack() {
  const { state, set, run, profiles, hooks, subagents, mcpServers, commands, packFor, actions } = usePanel()
  const [refused, setRefused] = React.useState("")
  const pack = packFor(state.confirmPack)
  if (!pack) return null
  const title = packTitle(pack)
  const holders = profiles.filter((profile) => profile.members.some((m) => m.packId === pack.id))
  const switched = state.data?.switches.some((s) => s.packId === pack.id && !pack.disabledOnSave?.includes(s.name))
  const close = () => set({ confirmPack: "" })
  // Read before the pack goes: an open item that leaves with it closes its panel.
  const holdsOpen = (reader: State["reader"]) => reader !== null && ("skill" in reader ? reader.pack
    : reader.kind === "hook" ? hooks.find((h) => h.id === reader.hookId)?.packId
    : reader.kind === "agent" ? subagents.find((a) => a.id === reader.agentId)?.packId
    : reader.kind === "mcp" ? mcpServers.find((m) => m.id === reader.mcpId)?.packId
    : commands.find((c) => c.id === reader.commandId)?.packId) === pack.id
  return (
    <Sheet title={`Remove ${title} from the library?`} description="Its source files stay." busy={state.busy} onClose={close}>
      {holders.length ? (
        <div className="mt-4 grid gap-2 text-sm">
          <span>First remove this pack from each profile:</span>
          <div className="flex flex-wrap gap-2">{holders.map((profile) => <Button key={profile.name} variant="outline" className={SMALL} onClick={() => { close(); actions.openProfile(profile.name) }}><span className="max-w-48 truncate">{`Open ${profile.name}`}</span></Button>)}</div>
        </div>
      ) : null}
      {switched ? (
        <div className="mt-4 grid justify-items-start gap-2 text-sm">
          <span>Restore settings before removing this pack.</span>
          <Button variant="outline" className={SMALL} onClick={() => { close(); set({ restoreOpen: true }) }}>Review Restore</Button>
        </div>
      ) : null}
      {refused ? <Refusal>{refused}</Refusal> : null}
      <SheetEnd>
        <Button variant="ghost" className={MEDIUM} disabled={state.busy} onClick={close}>Cancel</Button>
        <Button variant="destructive" className={MEDIUM} disabled={state.busy || Boolean(holders.length || switched)} onClick={() => {
          setRefused("")
          void run(async () => {
            try {
              const removed = await request("packdeck.pack.remove", { pack: pack.id })
              set((now) => ({ confirmPack: "", reader: holdsOpen(now.reader) ? null : now.reader }))
              return removed
            } catch (error) { setRefused((error as Error)?.message || String(error)); throw error }
          }, `Removing ${title}`)
        }}>Confirm remove</Button>
      </SheetEnd>
    </Sheet>
  )
}
