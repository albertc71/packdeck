// Home: the profiles as decks to turn on and off, under what they give the agents and what needs the person.
import * as React from "react"

import { CheckIcon, LinkIcon, PlusIcon, ShuffleIcon, UploadIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

import { FirstDone, FirstRun, StayedAsItWas, Unread, UnreadProfiles } from "./first-run"
import { agentReach } from "./home-model"
import { AgentStack, MEDIUM, MENU, MENU_ITEM, ScreenHeading, useContents, useLoaded, useMenuFocus } from "./home-parts"
import { count, type Profile } from "./model"
import { NeedsYou } from "./needs-you"
import { usePanel, viewOn } from "./panel-state"
import { PanelSwitch } from "./parts"
import { ProfilePage } from "./profile-page"
import { ProfileSyncDialog, type ProfileSyncMode } from "./profile-sync-dialog"
import { SaveCurrentProfileDialog } from "./save-current-profile-dialog"

const DECK_COLOURS = ["#4f46e5", "#0d9488", "#c2571a", "#7c3aed", "#be185d", "#0369a1"]

export function Home() {
  const { state, set, profiles, profilesError, profileFor } = usePanel()
  const [sync, setSync] = React.useState<{ mode: ProfileSyncMode; first?: string } | null>(null)
  const open = profileFor(state.profileOpen)
  const came = React.useRef("")
  React.useEffect(() => {
    if (state.profileOpen) { came.current = state.profileOpen; return }
    const back = came.current
    came.current = ""
    if (back && document.activeElement === document.body) document.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(`profile:${back}`)}"]`)?.focus()
  }, [state.profileOpen])
  const done = state.firstDone && profileFor(state.firstDone.name)?.on ? state.firstDone : null
  return (
    <div className="min-w-0 flex-1 overflow-auto text-sm">
      {open ? <ProfilePage key={open.name} profile={open} onExport={() => setSync({ mode: "export", first: open.name })} />
        : done ? <FirstDone done={done} />
        : !state.data ? <Unread />
        : profilesError ? <UnreadProfiles />
        : profiles.length ? <Decks onImport={() => setSync({ mode: "import" })} />
        : <FirstRun onImport={() => setSync({ mode: "import" })} />}
      {sync ? <ProfileSyncDialog mode={sync.mode} first={sync.first} onClose={() => setSync(null)} /> : null}
      {state.captureProfileOpen ? <SaveCurrentProfileDialog onClose={() => set({ captureProfileOpen: false })} /> : null}
    </div>
  )
}

function Decks({ onImport }: { onImport: () => void }) {
  const menu = useMenuFocus()
  const { state, profiles, agents, memberSkills, enabled, skillsLoaded, actions } = usePanel()
  const contentsOf = useContents()
  const { reached } = agentReach(agents)
  const on = profiles.filter((profile) => profile.on)
  const held = on.flatMap((profile) => memberSkills(profile))
  const loaded = useLoaded([...new Set(held.map((skill) => skill.name))])
  // A profile keeps a skill in some agents after its own switch goes off, so what the agents load decides. A library
  // saved by an older version does not say what they load.
  const ready = [...new Set(held.filter((skill) => skillsLoaded ? reached.some((agent) => loaded.get(skill.name)?.has(agent.id)) : enabled(skill.packId, skill.name, undefined, skill.relativePath)).map((skill) => skill.name))]
  const everywhere = reached.length > 0 && ready.every((name) => reached.every((agent) => loaded.get(name)?.has(agent.id)))
  const holds = (profile: Profile) => {
    const all = contentsOf(profile)
    const more = all.hooks.length + all.servers.length + all.subagents.length + all.commands.length
    return `${count(all.skills.length, "skill")}${more ? `, ${more} more` : ""}`
  }
  return (
    <div className="mx-auto w-full max-w-[900px] px-8 pt-[26px] pb-[84px] max-[700px]:px-4 max-[700px]:pt-5">
      <div className="mb-[22px] flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <ScreenHeading className="text-2xl">{on.length ? `${count(on.length, "profile")} on` : "Nothing is on"}</ScreenHeading>
          <p className="mt-[5px] text-muted-foreground">{!on.length ? "Flip a profile to use its skills" : !held.length ? "No skills in it yet" : !ready.length ? "No skills ready in your agents" : `${count(ready.length, "skill")} ready ${!everywhere ? "in your agents" : reached.length === 1 ? `in ${reached[0].display}` : `in all ${reached.length} agents`}`}</p>
        </div>
        <DropdownMenu onOpenChange={menu.onOpenChange}>
          <DropdownMenuTrigger ref={menu.trigger} render={<Button variant="brand" className={MEDIUM} data-focus-key="home-new" />}><PlusIcon data-icon="inline-start" />New</DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={6} finalFocus={menu.finalFocus} className={MENU}>
            <DropdownMenuItem className={MENU_ITEM} data-focus-key="new-profile" onClick={actions.startCreate}><PlusIcon />New profile</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} data-focus-key="home-add" onClick={actions.startAdd}><LinkIcon />Add a link or folder</DropdownMenuItem>
            {viewOn(state.data, "studio") && viewOn(state.data, "mix-with-ai") ? <DropdownMenuItem className={MENU_ITEM} data-focus-key="mix-with-ai" onClick={() => actions.studio("mix")}><ShuffleIcon />Mix a profile with AI</DropdownMenuItem> : null}
            <DropdownMenuSeparator />
            <DropdownMenuItem className={MENU_ITEM} data-focus-key="save-current-profile" disabled={state.busy} onClick={actions.startCaptureProfile}><CheckIcon />Save what is on now</DropdownMenuItem>
            <DropdownMenuItem className={MENU_ITEM} data-focus-key="profiles-import" disabled={state.busy} onClick={onImport}><UploadIcon />Import profiles</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <NeedsYou />
      {state.skipped.length ? <div className="-mt-3 mb-6"><StayedAsItWas /></div> : null}
      <ul aria-label="Profiles" className="grid list-none grid-cols-[repeat(auto-fill,minmax(214px,1fr))] gap-x-5 gap-y-[30px] p-0 pt-3.5">
        {profiles.map((profile, index) => (
          <li key={profile.name} className="deck" data-on={profile.on ? "" : undefined} style={{ "--deck": DECK_COLOURS[index % DECK_COLOURS.length] } as React.CSSProperties}>
            <div className="deck-card flex flex-col p-4">
              <button type="button" data-focus-key={`profile:${profile.name}`} onClick={() => actions.openProfile(profile.name)}
                className="flex min-h-0 w-full flex-1 flex-col items-start rounded-lg text-left outline-none after:absolute after:inset-0 after:rounded-[14px] focus-visible:after:ring-3 focus-visible:after:ring-ring/50">
                <span className="line-clamp-2 text-lg leading-tight font-[620] tracking-[-.01em] [overflow-wrap:anywhere]">{profile.name}</span>
                <span className="mt-[3px] text-[13px] text-muted-foreground">{holds(profile)}</span>
              </button>
              <div className="flex items-center justify-between gap-3">
                <AgentStack agents={reached} off={!profile.on} />
                <span className="relative z-[2] flex"><PanelSwitch size="lg" checked={profile.on} label={`Turn ${profile.on ? "off" : "on"} ${profile.name}`} focusKey={`profile-switch:${profile.name}`} disabled={state.busy} onChange={() => actions.toggleProfile(profile.name, !profile.on)} /></span>
              </div>
            </div>
          </li>
        ))}
        <li>
          <button type="button" data-focus-key="new-profile-tile" onClick={actions.startCreate}
            className="grid h-[156px] w-full place-content-center place-items-center gap-2 rounded-[14px] border-[1.5px] border-dashed font-medium text-muted-foreground transition-colors outline-none hover:bg-surface hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50">
            <PlusIcon className="size-[18px]" />New profile
          </button>
        </li>
      </ul>
    </div>
  )
}
