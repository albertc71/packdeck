// The read-only preview a first, changed or risky switch opens. Nothing is written until its last button is pressed.
import * as React from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"

import { switchClashes } from "../../../src/profile-preview-rule"
import { clashEffect, desktopServer, impactSwitches, nameList } from "./home-model"
import { Fold, MEDIUM, Refusal, Sheet, SheetEnd, SheetRow, SMALL, useContents } from "./home-parts"
import { APPROVAL_UNREAD } from "./hub-shared"
import { count, request } from "./model"
import { markProfileImpactSeen, usePanel, viewOn } from "./panel-state"
import { useFreshCheck } from "./set-checks"

export function ProfileImpact() {
  const { state, set, run, profiles, clashes, allClashes, partsError, agents, hooks, actions, undoOf } = usePanel()
  const contentsOf = useContents()
  const impact = state.profileImpact!
  const profile = profiles.find((item) => item.name === impact.name)
  const switches = impactSwitches(impact, profiles)
  const change = { operations: switches.map((item) => ({ op: "switch" as const, id: `profile:${item.name}`, enabled: item.enabled })) }
  const { fresh, checking, checkError } = useFreshCheck(true, "packdeck.plugins.check", { set: change, profile: impact.name })
  // Not the page's error, which can be older than this preview or come from another action.
  const [refused, setRefused] = React.useState<{ impact: typeof impact; reason: string; digest: string; current: boolean } | null>(null)
  // A press that failed for another reason leaves the same check, and pressing again would not help.
  const checkedAgain = refused?.current && !checking && fresh?.ok && fresh.digest !== refused.digest
  const goingOff = switches.filter((item) => !item.enabled && item.name !== impact.name).map((item) => item.name)
  const goingOn = switches.filter((item) => item.enabled && item.name !== impact.name).map((item) => item.name)
  const contents = profile ? contentsOf(profile) : null
  // Undoing "Use only this profile" moves several profiles, so what waits in any of them is named.
  const parts = switches.flatMap((item) => {
    const moved = profiles.find((other) => other.name === item.name)
    return moved && (item.name === impact.name || item.enabled) ? contentsOf(moved).parts : []
  }).filter((part, index, all) => all.findIndex((other) => other.id === part.id && other.name === part.name) === index)
  const code = parts.filter((part) => part.kind === "hook" || part.kind === "server").filter((part) => impact.enabled || part.status !== "allowed")
  const refusedParts = parts.filter((part) => part.status === "refused")
  const clash = impact.exclusive
    ? []
    : (fresh?.clashes ?? switchClashes(profiles, switches, allClashes, clashes, false))
  const holds = contents ? nameList([
    contents.skills.length && count(contents.skills.length, "skill"),
    contents.subagents.length && count(contents.subagents.length, "subagent"),
    contents.commands.length && count(contents.commands.length, "command"),
  ].filter(Boolean) as string[]) : ""
  const one = contents ? contents.skills.length + contents.subagents.length + contents.commands.length === 1 : false
  const cancel = () => set({ profileImpact: null })
  const verb = impact.enabled ? "Turn on" : "Turn off"
  const agentName = (id: string) => agents.find((agent) => agent.id === id)?.display ?? id
  const files = (fresh?.destinations ?? []).flatMap((item) => item.files.map((file) => ({ file, agents: item.agents })))
  const seenFiles = [...new Map(files.map((item) => [item.file, item])).values()]
  // The parts list names a pack's hook by its event and a hash, so the hook's own name says what it is.
  const partName = (part: (typeof code)[number]) =>
    (part.kind === "hook" ? hooks.find((hook) => hook.id === part.id)?.name?.replace(/^hook on /, "") : undefined) ?? part.name ?? part.label ?? part.id
  const review = (part: (typeof code)[number]) => {
    cancel()
    if (!part.id || !viewOn(state.data, "inspector")) actions.go("skills", "all", part.kind === "server" ? "mcp" : "hooks")
    else if (part.kind === "hook") actions.openHookInspector(part.id)
    else actions.openMcpInspector(part.id)
  }
  const confirm = () => void run(async () => {
    setRefused(null)
    const result = await request("packdeck.plugins.apply", { set: fresh!.prepared ?? change, digest: fresh!.digest }).catch(async (error: unknown) => {
      const current = await actions.readAfterRefusal()
      setRefused({ impact, reason: (error as Error)?.message || String(error), digest: fresh!.digest, current })
      throw error
    })
    markProfileImpactSeen(impact.name, profile)
    // The switch itself is done. Without this record the tray only shows the preview once more.
    if (fresh!.scope) await request("packdeck.profile.previewed", { name: impact.name, scope: fresh!.scope }).catch(() => undefined)
    set({ profileImpact: null })
    return result
  }, `Switching ${impact.name}`, undoOf(impact.exclusive ? `Only ${impact.name} is on` : impact.back ? "Undone" : `${impact.name} is ${impact.enabled ? "on" : "off"}`, switches))
  return (
    <Sheet
      testId="switch-preview"
      title={impact.exclusive && goingOff.length ? `Use only ${impact.name}?` : `${verb} ${impact.name}?`}
      busy={state.busy}
      onClose={cancel}
      description={profile
        ? <>
            {holds ? `${holds} ${impact.enabled ? one ? "becomes available" : "become available" : one ? "leaves your agents" : "leave your agents"}.` : "This profile holds no skills yet."}
            {goingOn.length ? ` Turns ${nameList(goingOn)} on.` : ""}
            {goingOff.length ? ` Turns ${nameList(goingOff)} off.` : ""}
            {` Nothing is written until you press ${verb}.`}
          </>
        : "This profile is no longer available."}
    >
      {/* In the preview, as it covers the notice line and the switch clears that line. */}
      {impact.notes?.length ? <Alert className="mt-3.5"><AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{impact.notes.join("\n")}</AlertDescription></Alert> : null}
      {fresh?.note ? <Alert className="mt-3.5"><AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{fresh.note}</AlertDescription></Alert> : null}
      {clash.length ? <p className="mt-3 text-warning-foreground">{clash.map((item) => {
        if (item.profiles.includes(impact.name)) {
          const others = item.profiles.filter((name) => name !== impact.name)
          return `${nameList(others)} also ${others.length === 1 ? "has" : "have"} ${item.name}. ${clashEffect(item, desktopServer(item, agents, profiles, contentsOf))}`
        }
        return `${nameList(item.profiles)} ${item.profiles.length === 2 ? "both" : "all"} have ${item.name}. ${clashEffect(item, desktopServer(item, agents, profiles, contentsOf))}`
      }).join(" ")}</p> : null}
      {code.length ? (
        <ul aria-label="Parts that run code" className="mt-3 list-none p-0">
          {code.map((part, index) => (
            <SheetRow key={part.id ?? index} title={`${part.kind === "hook" ? "Hook" : "Tool server"}: ${partName(part)}`}
              detail={part.status === "allowed" ? "Allowed by you" : part.status === "refused" ? part.refused ?? "Refused, it stays off" : part.status === "changed" ? "Changed since you allowed it. Off until you say yes." : part.status === "unread" ? `${APPROVAL_UNREAD}. Packdeck cannot tell whether you allowed it.` : "Off until you say yes"}>
              {part.status !== "allowed" ? <Button variant="outline" className={SMALL} aria-label={`Review ${partName(part)}`} onClick={() => review(part)}>Review</Button> : null}
            </SheetRow>
          ))}
        </ul>
      ) : null}
      {refusedParts.length ? <p className="mt-3 text-warning-foreground">{count(refusedParts.length, "part")} refused by Packdeck, and left out.</p> : null}
      {partsError ? <Refusal>{partsError}</Refusal> : null}
      {checkError ? <Refusal>{checkError}</Refusal> : fresh?.refusals.length ? <Refusal>{fresh.refusals.map((item) => item.text).join("\n")}</Refusal> : null}
      {refused?.impact === impact ? <Refusal>{refused.reason}</Refusal> : null}
      {refused?.impact === impact && checkedAgain ? <p role="status" className="mt-3 text-[13px] text-muted-foreground">Packdeck has checked again, and the preview above shows what would happen now. Press {verb} again to go ahead.</p> : null}
      {checking && !fresh ? <p role="status" className="mt-3 text-[13px] text-muted-foreground">Checking what will change</p> : null}
      {fresh && !checkError ? (
        <Fold title="Files Packdeck will write">
          {fresh.steps.map((step, index) => <p key={index}>{step.text}</p>)}
          {seenFiles.length ? <ul className="list-disc space-y-1 pl-4">{seenFiles.map((item) => <li key={item.file}>{nameList(item.agents.map(agentName))}: {item.file}</li>)}</ul> : null}
          <p>Undo or Restore agent settings takes this back. An agent that is already open may need a new session.</p>
        </Fold>
      ) : null}
      <SheetEnd>
        <Button variant="outline" className={MEDIUM} disabled={state.busy} onClick={cancel}>Cancel</Button>
        <Button variant="brand" className={MEDIUM} data-focus-key="confirm-switch" disabled={!profile || state.busy || checking || !fresh?.ok || !fresh.digest} onClick={confirm}>{verb}</Button>
      </SheetEnd>
    </Sheet>
  )
}
