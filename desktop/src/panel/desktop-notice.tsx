// The one notice for skills that are off everywhere but in the Grok Build desktop app. Nothing moves until its button is
// pressed.
import { TriangleAlertIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import { agentName } from "../../../src/harness-registry"
import { copyHoldsFolders } from "../../../src/skill-folder"
import { desktopLeftovers } from "./home-model"
import { SMALL } from "./home-parts"
import { wordList } from "./model"
import { usePanel } from "./panel-state"

export function DesktopNotice() {
  const { state, installed, skillsLoaded, agents, actions } = usePanel()
  const left = desktopLeftovers(installed, skillsLoaded, agents)
  if (!left.length) return null
  const names = [...new Set(left.map((item) => item.name))].sort((a, b) => a.localeCompare(b))
  const one = names.length === 1
  const app = agentName("cursor")
  const held = names.filter((name) => state.data?.savedCopies?.some((copy) => copyHoldsFolders(copy.skills, copy.names, name)))
  return (
    <section
      aria-label={`Skills still on in ${app}`}
      className="mb-3 ml-12 flex max-h-40 w-[calc(100%-96px)] max-w-[920px] shrink-0 gap-2 overflow-auto rounded-xl bg-warning-soft px-3.5 py-2.5 text-[13px] text-warning-foreground max-[900px]:ml-8 max-[900px]:w-[calc(100%-48px)]"
    >
      <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-[min(100%,28ch)] flex-1">
          <p><b className="font-semibold">{one ? `${names[0]} is off in your other agents but still loads in ${app}.` : `${names.length} skills are off in your other agents but still load in ${app}.`}</b>{` Switching ${one ? "it" : "them"} off there moves ${one ? "its folder" : "their folders"} aside, and switching ${one ? "it" : "them"} on puts ${one ? "it" : "them"} back.`}</p>
          {one ? null : <p className="mt-1 text-foreground [overflow-wrap:anywhere]">{names.join(", ")}</p>}
          {held.length ? <p className="mt-1">{`${wordList(held)} also ${held.length === 1 ? "comes" : "come"} through a profile, so ${held.length === 1 ? "it stays" : "they stay"} on there until Claude Code's saved copy is renewed.`}</p> : null}
        </div>
        <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} data-focus-key="desktop-switch-off" disabled={state.busy}
          onClick={() => actions.toggleSkillsBatch(left.map((item) => ({ packId: item.packId, relativePath: item.relativePath, name: item.name, harness: "cursor" as const })), [], [], false)}>
          {`Switch ${one ? "it" : "them"} off there too`}
        </Button>
      </div>
    </section>
  )
}
