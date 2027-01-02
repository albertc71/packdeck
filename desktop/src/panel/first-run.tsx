// The first minute: which agent has which skill, the read-only preview of sharing them, and what was gained.
import * as React from "react"

import { HarnessIcon, type AgentIdentity } from "@/components/harness-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"

import type { CurrentStateProfilePreview } from "../../../src/engine"
import { agentName } from "../../../src/harness-registry"
import { agentReach, installedCoverage, loadedCoverage, nameList, type CoverageRow } from "./home-model"
import { BIG, COLUMN, Fold, MEDIUM, PAGE, QUIET, Refusal, ReloadSteps, ScreenHeading, Sheet, SheetEnd, SheetRow, SMALL } from "./home-parts"
import { count, request, type Snapshot } from "./model"
import { NeedsYou } from "./needs-you"
import { markProfileImpactSeen, usePanel, type ChangeSet } from "./panel-state"
import { defaultCaptureName } from "./save-current-profile-dialog"
import { useFreshCheck } from "./set-checks"

const column = "max-w-[560px]"
const sub = "mt-[3px] text-muted-foreground"
const acts = "mt-[22px] flex flex-wrap items-center gap-[18px]"

const DOT = {
  have: ["bg-switch border-switch mark-dot", "has it"],
  will: ["border-2 border-dashed border-brand bg-brand-soft", "will get it"],
  none: ["border-switch-off", "does not have it"],
} as const
const Dot = ({ kind }: { kind: keyof typeof DOT }) => <span role="img" aria-label={DOT[kind][1]} className={`mx-auto block size-3.5 rounded-full border-[1.5px] ${DOT[kind][0]}`} />

function Coverage({ rows, agents, picked, onPick, gets }: { rows: CoverageRow[]; agents: AgentIdentity[]; picked?: Set<string>; onPick?: (name: string) => void; gets?: Set<string> }) {
  return (
    <div className="mt-5 max-h-[min(48vh,436px)] overflow-auto">
      <table className="w-full table-fixed border-collapse text-sm" aria-label="Which agent has which skill">
        <thead className="sticky top-0 z-10 bg-background">
          <tr>
            <th scope="col"><span className="sr-only">Skill</span></th>
            {agents.map((agent) => (
              <th key={agent.id} scope="col" className="w-[84px] pb-2 text-center align-top text-xs font-medium text-muted-foreground max-[520px]:w-12">
                <HarnessIcon harness={agent.id} className="mx-auto mb-1 size-5" /><span className="max-[520px]:sr-only">{agent.display}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const on = !picked || picked.has(row.name)
            return (
              <tr key={row.name} className="h-9">
                <th scope="row" className="truncate pr-2 text-left font-medium" title={row.name}>
                  {onPick ? <label className="flex items-center gap-2.5"><Checkbox checked={on} onCheckedChange={() => onPick(row.name)} /><span className="truncate">{row.name}</span></label> : row.name}
                </th>
                {agents.map((agent) => <td key={agent.id}><Dot kind={row.have.has(agent.id) ? "have" : gets?.has(agent.id) && on ? "will" : "none"} /></td>)}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

// The Grok Build desktop app takes no profile of its own, and has each one through the copy Claude Code saves of it.
const unreachedNote = (reached: AgentIdentity[], unreached: AgentIdentity[]) => {
  const through = reached.some((agent) => agent.id === "claude") && unreached.some((agent) => agent.id === "cursor")
  const rest = unreached.filter((agent) => !(through && agent.id === "cursor"))
  return [
    through ? `${agentName("cursor")} gets your profiles through ${agentName("claude")}.` : "",
    rest.length ? `Profiles do not reach ${nameList(rest.map((agent) => agent.display))}. ${rest.length === 1 ? "It keeps what it has" : "They keep what they have"}.` : "",
  ].filter(Boolean).join(" ")
}

// A library that could not be read is not an empty one, so nothing here says what the person has.
export function Unread({ what = "skills and profiles", embedded = false }: { what?: string; embedded?: boolean }) {
  const { state, actions } = usePanel()
  return (
    <div className={embedded ? `min-h-0 flex-1 overflow-auto pt-6 text-sm ${COLUMN}` : PAGE} data-testid="library-unread">
      <div className={column}>
        {embedded
          ? <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">Packdeck could not read your library</h2>
          : <ScreenHeading className="text-2xl">Packdeck could not read your library</ScreenHeading>}
        <p className={sub}>Your {what} show here once it can.</p>
        <div className={acts}><Button variant="brand" className={BIG} data-focus-key="read-again" disabled={state.busy} onClick={actions.refresh}>Try again</Button></div>
      </div>
    </div>
  )
}

// In place of the first-run screen, which would say there are no profiles. The notice above the view names the file.
export function UnreadProfiles() {
  return (
    <div className={PAGE} data-testid="profiles-unread">
      <div className={column}>
        <ScreenHeading className="text-2xl">Your profiles cannot be shown</ScreenHeading>
        <p className={sub}>Packdeck could not read profiles.json and left it as it is. Your profiles show here again as soon as the file is fixed.</p>
        <div className="mt-7 empty:hidden"><NeedsYou /></div>
      </div>
    </div>
  )
}

export function FirstRun({ onImport }: { onImport: () => void }) {
  const { state, installed, skillsLoaded, packs, hooks, subagents, mcpServers, commands, agents, actions } = usePanel()
  const [step, setStep] = React.useState<"found" | "check">("found")
  const [other, setOther] = React.useState(false)
  const { reached, unreached } = agentReach(agents)
  const rows = React.useMemo(() => installedCoverage(installed, skillsLoaded), [installed, skillsLoaded])
  if (step === "check") return <CheckStep rows={rows} reached={reached} unreached={unreached} onBack={() => setStep("found")} />
  const share = rows.length > 0 && reached.length > 0
  const inLibrary = new Set(packs.flatMap((pack) => pack.skills.map((skill) => skill.name))).size
  const everywhere = rows.every((row) => reached.every((agent) => row.have.has(agent.id)))
  const captures = installed.length > 0 || hooks.length > 0 || subagents.length > 0 || mcpServers.length > 0 || commands.length > 0
  const otherWays = <Button variant="ghost" className={QUIET} data-focus-key="other-ways" onClick={() => setOther(true)}>Other ways to start</Button>
  return (
    <div className={PAGE} data-testid="first-open">
      <div className={column}>
        {share ? (
          <>
            <ScreenHeading className="text-2xl">{`You already have ${count(rows.length, "skill")}`}</ScreenHeading>
            <p className={sub}>{everywhere ? `${rows.length === 1 ? "It already works" : "They already work"} in ${reached.length === 1 ? reached[0].display : "all your agents"}.` : rows.length === 1 ? "It works in only some of your agents." : rows.every((row) => reached.some((agent) => !row.have.has(agent.id))) ? "Each works in only some of your agents." : "Some work in only some of your agents."}</p>
            <Coverage rows={rows} agents={reached} />
            <div className={acts}>
              <Button variant="brand" className={BIG} data-focus-key="save-current-profile" disabled={state.busy} onClick={() => setStep("check")}>Save my current setup</Button>
              {otherWays}
            </div>
          </>
        ) : (
          <>
            <ScreenHeading className="text-2xl">{rows.length ? `You already have ${count(rows.length, "skill")}` : inLibrary ? `You have ${count(inLibrary, "skill")}, none on yet` : "No skills found yet"}</ScreenHeading>
            <p className={sub}>{rows.length ? "Packdeck found no agent that a profile can reach yet." : inLibrary ? "Put the ones you want in a profile, then turn it on for every agent." : "Bring in a pack someone shared, or start with an empty profile."}</p>
            <div className={acts}>
              <Button variant={inLibrary ? "outline" : "brand"} className={`${BIG} ${inLibrary ? "order-2" : ""}`} data-focus-key="first-add" onClick={actions.startAdd}>Add a link or folder</Button>
              <Button variant={inLibrary ? "brand" : "outline"} className={BIG} data-focus-key="first-profile" onClick={actions.startCreate}>Create a profile</Button>
            </div>
            <div className="mt-3 -ml-1">{otherWays}</div>
          </>
        )}
        {unreached.length ? <p className="mt-[18px] text-[13px] text-muted-foreground">{unreachedNote(reached, unreached)}</p> : null}
        <div className="mt-7 empty:hidden"><NeedsYou /></div>
      </div>
      {other ? (
        <Sheet title="Other ways to start" onClose={() => setOther(false)}>
          <ul className="mt-2 list-none p-0">
            <SheetRow title="Add a link or folder" detail="Bring in a pack someone shared"><Button variant="outline" className={SMALL} onClick={() => { setOther(false); actions.startAdd() }}>Add</Button></SheetRow>
            <SheetRow title="Import profiles" detail="From another computer"><Button variant="outline" className={SMALL} data-focus-key="profiles-import" onClick={() => { setOther(false); onImport() }}>Import</Button></SheetRow>
            <SheetRow title="Empty profile" detail="Pick skills yourself"><Button variant="outline" className={SMALL} onClick={() => { setOther(false); actions.startCreate() }}>Create</Button></SheetRow>
            {captures && !share ? <SheetRow title="Save what is on now" detail={rows.length ? "Skills and other parts you use" : "Hooks, subagents and commands you use"}><Button variant="outline" className={SMALL} onClick={() => { setOther(false); actions.startCaptureProfile() }}>Save</Button></SheetRow> : null}
            <SheetRow title="Look for skills again" detail="Reads your agents' skill folders"><Button variant="outline" className={SMALL} disabled={state.busy} onClick={() => { setOther(false); actions.refresh() }}>Look</Button></SheetRow>
            <SheetRow title="Just look around"><Button variant="outline" className={SMALL} onClick={() => { setOther(false); actions.go("skills", "all", "skills") }}>Open</Button></SheetRow>
          </ul>
          <SheetEnd><Button variant="outline" className={MEDIUM} onClick={() => setOther(false)}>Back</Button></SheetEnd>
        </Sheet>
      ) : null}
    </div>
  )
}

const KIND = { skill: "Skill", hook: "Hook", mcp: "MCP server", agent: "Subagent", command: "Command" } as Record<string, string>

function CheckStep({ rows, reached, unreached, onBack }: { rows: CoverageRow[]; reached: AgentIdentity[]; unreached: AgentIdentity[]; onBack: () => void }) {
  const { state, set, run, profiles, agents } = usePanel()
  const [capture, setCapture] = React.useState<CurrentStateProfilePreview | null>(null)
  const [captureError, setCaptureError] = React.useState("")
  const [left, setLeft] = React.useState<Set<string>>(() => new Set())
  const [name, setName] = React.useState(() => defaultCaptureName(profiles.map((item) => item.name)))
  const [refused, setRefused] = React.useState("")
  // The engine reads the whole library for a check, so a name is checked once its typing pauses, not on each key.
  const [settled, setSettled] = React.useState(name.trim())
  React.useEffect(() => {
    const timer = setTimeout(() => setSettled(name.trim()), 250)
    return () => clearTimeout(timer)
  }, [name])
  React.useEffect(() => {
    let live = true
    request("packdeck.profile.capture.preview").then(
      (answer: CurrentStateProfilePreview) => { if (live) { setCapture(answer); setCaptureError("") } },
      (error: unknown) => { if (live) setCaptureError((error as Error)?.message || String(error)) },
    )
    return () => { live = false }
  }, [state.data])
  const found = new Map(rows.map((row) => [row.name, row.have]))
  const skills = (capture?.included ?? []).filter((item) => item.kind === "skill")
  const others = (capture?.included ?? []).filter((item) => item.kind !== "skill")
  const unavailable = (capture?.omitted ?? []).filter((item) => item.kind === "folder")
  const otherOmitted = (capture?.omitted ?? []).filter((item) => item.kind !== "folder")
  const otherNames = nameList(others.map((item) => `${item.kind === "mcp" ? KIND.mcp : (KIND[item.kind] ?? item.kind).toLowerCase()} ${item.name}`))
  const shown = skills.map((item) => ({ name: item.name, have: found.get(item.name) ?? new Set<string>() })).sort((a, b) => a.name.localeCompare(b.name))
  const picked = skills.filter((item) => !left.has(item.name))
  const id = `profile:${settled}`
  const change: ChangeSet = { operations: [
    { op: "add", id },
    ...picked.map((item) => ({ op: "add-member" as const, profile: id, pack: `pack:${item.packId}`, skill: item.member.skillName ?? item.name, ...(item.member.relativePath ? { relativePath: item.member.relativePath } : {}) })),
    { op: "switch", id, enabled: true },
  ] }
  const ready = Boolean(capture && settled && picked.length)
  const { fresh, checking, checkError } = useFreshCheck(ready, "packdeck.plugins.check", { set: change })
  const goes = new Set(fresh?.destinations?.length ? fresh.destinations.flatMap((item) => item.agents) : reached.map((agent) => agent.id))
  const files = [...new Map((fresh?.destinations ?? []).flatMap((item) => item.files.map((file) => [file, item.agents] as const))).entries()]
  const agentName = (agent: string) => agents.find((item) => item.id === agent)?.display ?? agent
  const turnOn = () => void run(async () => {
    setRefused("")
    let result: { effects?: string[] }
    try {
      result = await request("packdeck.plugins.apply", { set: fresh!.prepared ?? change, digest: fresh!.digest }) as { effects?: string[] }
    } catch (error) {
      setRefused((error as Error)?.message || String(error))
      throw error
    }
    set({ firstDone: { name: settled, skills: picked.map((item) => item.name) }, selected: settled, target: settled })
    type Said = { effects?: string[]; report?: { effects?: string[] } }
    // The set format carries skills only, so the installed subagents and commands, which need no yes, join right after.
    // The profile is on by then: a refusal of this second write is told beside what the first one did, never instead.
    const more = others.length ? await request("packdeck.profile.addMany", { name: settled, items: others.map((item) => item.member) }).catch((error: unknown): Said => ({
      effects: [`${settled} is on, but ${otherNames} did not join it: ${(error as Error)?.message || String(error)}`],
    })) as Said : undefined
    // Without this reading the next switch only asks once more, and run() reads the snapshot again and names a failure.
    const after = await request("packdeck.snapshot").catch(() => undefined) as Snapshot | undefined
    if (after) markProfileImpactSeen(settled, after.profiles.find((item) => item.name === settled))
    const said = (value?: Said) => value?.report?.effects ?? value?.effects ?? []
    return { ...result, effects: [...new Set([...said(result), ...said(more)])] }
  }, `Turning on ${settled}`)
  return (
    <div className={PAGE} data-testid="first-check">
      <div className={column}>
        <ScreenHeading className="text-2xl">Here is what will change</ScreenHeading>
        <p className={sub}>Nothing is written until you turn it on.</p>
        {captureError ? <Refusal>{captureError}</Refusal> : null}
        {capture ? (
          <Coverage rows={shown} agents={reached} gets={goes} picked={new Set(picked.map((item) => item.name))}
            onPick={(skill) => setLeft((now) => { const next = new Set(now); if (!next.delete(skill)) next.add(skill); return next })} />
        ) : captureError ? null : <p role="status" className="mt-5 text-muted-foreground">Reading what is on now</p>}
        <div className="mt-3 flex flex-wrap gap-4 text-[13px] text-muted-foreground" aria-hidden="true">
          <span className="flex items-center gap-2"><i className={`size-3.5 rounded-full border-[1.5px] ${DOT.have[0]}`} />Has it now</span>
          <span className="flex items-center gap-2"><i className={`size-3.5 rounded-full ${DOT.will[0]}`} />Will get it</span>
        </div>
        {others.length ? <p className="mt-3 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{`Also saved: ${otherNames}.`}</p> : null}
        {unavailable.length ? (
          <Alert variant="warning" className="mt-3.5" data-testid="first-check-unopened">
            <AlertDescription>
              <ul className="list-none space-y-1 p-0">
                {unavailable.map((item) => <li key={item.name} className="[overflow-wrap:anywhere]">{item.detail}</li>)}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
        <label className="mt-[18px] flex max-w-[290px] items-center gap-3 text-sm font-medium">Name
          <Input aria-label="Profile name" className="h-9 font-normal" value={name} aria-invalid={!name.trim()} disabled={state.busy} onChange={(event) => setName(event.target.value)} />
        </label>
        {checkError ? <Refusal>{checkError}</Refusal> : ready && fresh?.refusals.length ? <Refusal>{fresh.refusals.map((item) => item.text).join("\n")}</Refusal> : null}
        {refused ? <Refusal>{refused}</Refusal> : null}
        <div className={acts}>
          <Button variant="brand" className={BIG} data-focus-key="first-turn-on" disabled={!ready || state.busy || checking || settled !== name.trim() || !fresh?.ok || !fresh.digest} onClick={turnOn}>Turn on</Button>
          <Button variant="ghost" className={QUIET} disabled={state.busy} onClick={onBack}>Back</Button>
        </div>
        <Fold title="Files Packdeck will write">
          {files.length ? <ul className="list-disc space-y-1 pl-4">{files.map(([file, ids]) => <li key={file}>{nameList(ids.map(agentName))}: {file}</li>)}</ul> : <p>{checking ? "Checking" : "Nothing yet"}</p>}
          <p>Your own skill files stay as they are.{unreached.length ? ` ${unreachedNote(reached, unreached)}` : ""}</p>
        </Fold>
        {otherOmitted.length ? (
          <Fold title="What is not saved in this profile">
            <ul className="list-disc space-y-1 pl-4">{otherOmitted.map((item, index) => <li key={index}><b className="font-medium text-foreground">{item.name}</b>: {item.detail}</li>)}</ul>
          </Fold>
        ) : null}
      </div>
    </div>
  )
}

export function FirstDone({ done }: { done: { name: string; skills: string[] } }) {
  const { state, set, skillsLoaded, installed, agents, actions } = usePanel()
  const { reached, unreached } = agentReach(agents)
  const rows = React.useMemo(() => loadedCoverage([...done.skills].sort((a, b) => a.localeCompare(b)), skillsLoaded, installed), [done, skillsLoaded, installed])
  const all = rows.length > 0 && reached.length > 0 && rows.every((row) => reached.every((agent) => row.have.has(agent.id)))
  return (
    <div className={PAGE} data-testid="first-done">
      <div className={column}>
        <ScreenHeading className="text-2xl">{all ? `${rows.length === 1 ? `${rows[0].name} now works` : `All ${rows.length} skills now work`} in ${reached.length === 1 ? reached[0].display : `all ${reached.length} agents`}` : reached.length ? "Your skills are shared" : `${done.name} is on`}</ScreenHeading>
        <p className={sub}>{state.reload.length ? "One step left: tell your open agents." : reached.length ? "New agent sessions pick them up." : "Packdeck finds no agent that a profile can reach now."}</p>
        {reached.length ? <Coverage rows={rows} agents={reached} /> : null}
        {state.reload.length ? <div className="mt-5"><ReloadSteps steps={state.reload} /></div> : null}
        <div className={acts}>
          <Button variant="brand" className={BIG} data-focus-key="first-finish" onClick={() => set({ firstDone: null, reload: [], notice: "" })}>Done</Button>
          <Button variant="ghost" className={QUIET} disabled={state.busy} onClick={() => { set({ firstDone: null }); actions.toggleProfile(done.name, false) }}>Undo</Button>
        </div>
        <StayedAsItWas extra={unreachedNote(reached, unreached)} />
        <div className="mt-7 empty:hidden"><NeedsYou /></div>
      </div>
    </div>
  )
}

export function StayedAsItWas({ extra = "" }: { extra?: string }) {
  const { state } = usePanel()
  if (!state.skipped.length && !extra) return null
  return (
    <Fold title="What stayed as it was">
      {state.skipped.length ? (
        <>
          <p>{`${count(state.skipped.length, "place")} already had the item or cannot take it, so Packdeck left ${state.skipped.length === 1 ? "it" : "them"} alone.`}</p>
          <ul className="list-disc space-y-1 pl-4">{state.skipped.map((line) => <li key={line}>{line}</li>)}</ul>
        </>
      ) : null}
      {extra ? <p>{extra}</p> : null}
    </Fold>
  )
}
