// The pieces every item's panel is built from, so a skill, a hook, a tool server, a subagent and a command all read the
// same way: what it is, whether it is on, what a person can do with it, then the details, folded.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CheckIcon, ChevronRightIcon, CopyIcon, GitCompareIcon, LockIcon, PlusIcon, TagIcon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { MEDIUM, Refusal, SMALL } from "./home-parts"
import { useFolds } from "./item-panel"
import { ACTIVE_UNKNOWN, APPROVAL_UNREAD, duplicateLabel } from "./hub-shared"
import { isWholePackMember, tagBadgeClass, wordList, type DuplicateStatus, type HarnessId, type HookRecord, type McpServerRecord, type Member, type Profile } from "./model"
import { OldCopies } from "./old-copies"
import { PackCare } from "./pack-care"
import { usePanel } from "./panel-state"
import { PanelSwitch } from "./parts"

export function PanelShell({ name, children }: { name: string; children: React.ReactNode }) {
  const { state, actions } = usePanel()
  const refused = state.refusedChange && state.refusedChange.reader === state.reader ? state.refusedChange.reason : ""
  return (
    <>
      <div className="flex items-start gap-2 pt-[18px] pr-4 pb-1 pl-[22px] group-data-over/panel:pl-8">
        <h2 id="item-panel-name" title={name} className="mt-1 line-clamp-2 min-w-0 flex-1 text-lg font-semibold [overflow-wrap:anywhere]">{name}</h2>
        <Button variant="ghost" size="icon" className="shrink-0 text-muted-foreground" aria-label="Close panel" data-focus-key="close-inspector" onClick={actions.closeReader}><XIcon /></Button>
      </div>
      <div className="doc-scroll min-h-0 flex-1 overflow-auto px-[22px] pb-6 group-data-over/panel:pl-8">{children}</div>
      {/* Below the part that scrolls, so no switch moves under the pointer when the reason appears. */}
      {refused ? <div data-testid="panel-refusal" className="max-h-[35vh] shrink-0 overflow-auto px-[22px] pb-3.5 group-data-over/panel:pl-8"><Refusal>{refused}</Refusal></div> : null}
    </>
  )
}

export function Missing({ name, what }: { name: string; what: string }) {
  const { state } = usePanel()
  return (
    <PanelShell name={name}>
      {state.readerError ? <Refusal>{state.readerError}</Refusal> : <p className="text-sm text-muted-foreground">{`This ${what} is no longer in your library.`}</p>}
    </PanelShell>
  )
}

export const Said = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">{children}</p>

const TONE = { plain: "font-normal", ok: "", warn: "text-warning-foreground", bad: "text-destructive-foreground" }
export type Tone = keyof typeof TONE

export function StateBox({ title, detail, tone = "plain", testId, children }: { title: React.ReactNode; detail?: React.ReactNode; tone?: Tone; testId?: string; children?: React.ReactNode }) {
  return (
    <div data-testid={testId} className="mt-4 flex items-center gap-3">
      <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        <b className={`block text-sm ${TONE[tone]}`}>{title}</b>
        {detail ? <span className="block text-[13px] text-muted-foreground">{detail}</span> : null}
      </div>
      {children}
    </div>
  )
}

export const Doings = ({ children }: { children: React.ReactNode }) => <div className="mt-3 flex flex-wrap gap-2 *:flex-1">{children}</div>

// One folded part. What it holds is built only while it is open, so a closed panel stays cheap to draw.
export function Part({ id, title, note, children }: { id: string; title: string; note?: React.ReactNode; children: React.ReactNode }) {
  const { open, toggle } = useFolds()
  const shown = open.includes(id)
  const body = React.useId()
  return (
    <section data-part={id} className="-mx-2 first-of-type:mt-4">
      <h3>
        <button type="button" aria-expanded={shown} aria-controls={shown ? body : undefined} data-focus-key={`part:${id}`} onClick={() => toggle(id)}
          className="flex min-h-[38px] w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-sm transition-colors duration-120 hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
          <span className="min-w-0 flex-1">{title}</span>
          {note ? <span className="max-w-[55%] shrink-0 truncate text-[13px] text-muted-foreground">{note}</span> : null}
          <ChevronRightIcon aria-hidden="true" className={`size-[15px] shrink-0 text-muted-foreground transition-transform duration-150 ${shown ? "rotate-90" : ""}`} />
        </button>
      </h3>
      {shown ? <div id={body} className="grid grid-cols-[minmax(0,1fr)] gap-2.5 px-2 pt-1 pb-4 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{children}</div> : null}
    </section>
  )
}

export function Facts({ rows }: { rows: Array<[label: string, value: React.ReactNode, testId?: string]> }) {
  return (
    <dl className="grid gap-2">
      {rows.filter(([, value]) => value !== null && value !== undefined && value !== "" && value !== false).map(([label, value, testId]) => (
        <div key={label}><dt>{label}</dt><dd data-testid={testId} className="text-foreground">{value}</dd></div>
      ))}
    </dl>
  )
}

export const Path = ({ children, testId }: { children: string; testId?: string }) => <code data-testid={testId} className="font-mono text-xs break-all text-foreground">{children}</code>

// The answer to a press belongs to the text it copied: only the latest press shows one, and give the button a key that
// changes with its text, so a write that ends after the person moved on shows nothing.
export function CopyButton({ text, label = "Copy", disabled }: { text: string | null | undefined; label?: string; disabled?: boolean }) {
  const [result, setResult] = React.useState<"copied" | "failed" | null>(null)
  const latest = React.useRef(0)
  React.useEffect(() => () => { latest.current = -1 }, [])
  React.useEffect(() => {
    if (result !== "copied") return
    const timer = setTimeout(() => setResult(null), 2000)
    return () => clearTimeout(timer)
  }, [result])
  const copy = async () => {
    const press = ++latest.current
    const answer = await navigator.clipboard.writeText(text ?? "").then(() => "copied" as const, () => "failed" as const)
    if (press === latest.current) setResult(answer)
  }
  return (
    <span className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" className={SMALL} disabled={disabled || text === null || text === undefined} onClick={() => void copy()}>
        {result === "copied" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
        <span aria-live="polite">{result === "copied" ? "Copied" : label}</span>
      </Button>
      {result === "failed" ? <span role="alert" className="text-[13px] text-destructive-foreground">Couldn’t copy to the clipboard. Select the text and copy it yourself.</span> : null}
    </span>
  )
}

export function Code({ children, testId, tall }: { children: React.ReactNode; testId?: string; tall?: boolean }) {
  return <pre data-testid={testId} className={`rounded-lg bg-background px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground ${tall ? "break-all" : "max-h-72 overflow-auto [overflow-wrap:anywhere]"}`}>{children}</pre>
}

// A file read for the panel: its text once it is here, why it could not be read, or that it is on its way.
export function ReadText({ text, error, children }: { text: string | null | undefined; error?: string; children: (text: string) => React.ReactNode }) {
  if (error) return <Refusal>{error}</Refusal>
  return text === null || text === undefined ? <p>Loading…</p> : <>{children(text)}</>
}

export type AgentLine = { harness: HarnessId; on: boolean; idle?: boolean; text: string; warn?: boolean; label: string; onToggle: (() => void) | null; press?: string; fixed?: string }

// A character that draws nothing, or turns the text around, could make a command read as another one. It shows as the
// `packdeck` command prints it, such as \u{202e}. Line breaks and tabs can be seen as they are.
export const seen = (text: string) => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`)

// The whole command or address, never shortened: a yes covers exactly this.
export function RunsExactly({ what, text }: { what: string; text: string }) {
  return (
    <div className="mt-3.5 grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <h3 className="text-[13px] text-muted-foreground">{what}</h3>
      <Code testId="runs-exactly" tall>{seen(text)}</Code>
    </div>
  )
}

const APPROVAL: Record<string, { tone: Tone; title: string; detail: string }> = {
  allowed: { tone: "ok", title: "Allowed", detail: "" },
  changed: { tone: "warn", title: "Changed since you said yes", detail: "It is not the file you allowed, so it stays off." },
  "still-active": { tone: "warn", title: "On without your yes", detail: "A copy your agents already have still runs it." },
  unread: { tone: "warn", title: APPROVAL_UNREAD, detail: "Packdeck cannot tell whether you allowed it." },
  refused: { tone: "bad", title: "Refused", detail: "Packdeck never lets this run." },
}
const WAITING = { tone: "warn" as Tone, title: "Off until you say yes", detail: "Read what it runs, then allow it or leave it off." }

type Approvable = Pick<HookRecord | McpServerRecord, "approvalStatus" | "refused" | "oldCopies">

// A yes alone starts nothing: a profile that is on has to hold the part too.
const runsWith = (profiles: string[]) => profiles.length ? `Runs with your ${wordList(profiles)} ${profiles.length === 1 ? "profile" : "profiles"}.` : "No profile that is on holds it, so it does not run yet."

// A yes covers one exact file, so what it runs stands between its state and the button that allows it.
export function Approval({ kind, part, activeIn, canAllow, canTakeBack, onAllow, onTakeBack, children }: {
  kind: "hook" | "mcp"; part: Approvable; activeIn: string[]; canAllow: boolean; canTakeBack: boolean; onAllow: () => void; onTakeBack: () => void; children: React.ReactNode
}) {
  const { state, profilesError, actions } = usePanel()
  const said = APPROVAL[part.approvalStatus ?? ""] ?? (part.refused ? APPROVAL.refused! : WAITING)
  const detail = said.tone === "ok" ? profilesError ? ACTIVE_UNKNOWN : runsWith(activeIn) : said.tone === "bad" ? part.refused || said.detail : [said.detail, part.refused].filter(Boolean).join(" ")
  const buttons = React.useRef<HTMLDivElement>(null)
  const pressed = React.useRef(false)
  // The pressed button leaves once its answer is saved, so the keyboard goes on from the one that took its place.
  React.useEffect(() => {
    if (state.busy || !pressed.current) return
    pressed.current = false
    if (document.activeElement === document.body || !document.activeElement) buttons.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true })
  }, [state.busy])
  const press = (action: () => void) => () => { pressed.current = true; action() }
  return (
    <div role="group" aria-label="Your yes" data-testid={`${kind}-approval-panel`}>
      <StateBox tone={said.tone} title={said.title} detail={detail} />
      {children}
      {canAllow ? <p className="mt-2 text-[13px] text-muted-foreground">If the file changes, Packdeck asks again.</p>
        : part.refused || part.approvalStatus === "unread" || said.tone !== "warn" ? null : <p className="mt-2 text-[13px] text-warning-foreground">Packdeck has no exact file to allow here, so it stays off.</p>}
      {part.oldCopies?.length ? <div className="mt-2"><OldCopies what={kind === "hook" ? "hook" : "tool server"} places={part.oldCopies} /></div> : null}
      {canAllow || canTakeBack ? (
        <div ref={buttons} className="mt-3 flex flex-wrap gap-2 *:flex-1">
          {canAllow ? <Button variant="brand" className={MEDIUM} data-focus-key={`${kind}-approve`} disabled={state.busy} onClick={press(onAllow)}>Allow this file</Button> : null}
          {canTakeBack ? <Button variant="outline" className={MEDIUM} data-focus-key={`${kind}-deny`} disabled={state.busy} onClick={press(onTakeBack)}>Take back my yes</Button>
            : <Button variant="outline" className={MEDIUM} data-focus-key={`${kind}-not-now`} onClick={actions.closeReader}>Not now</Button>}
        </div>
      ) : null}
    </div>
  )
}

// Any agent can be given a skill, so a skill's panel also names the person's agents that do not have it. The other types
// work in only some agents, where naming the rest would suggest they could be added there.
export function AgentsPart({ lines, everyAgent, note, children }: { lines: AgentLine[]; everyAgent?: boolean; note?: string; children?: React.ReactNode }) {
  const { state, agents, profilesError } = usePanel()
  const busy = state.busy || state.readerRefreshing
  const without = !everyAgent ? [] : agents.filter((agent) => agent.folderFound && !agent.paused && agent.id !== "custom" && !lines.some((line) => line.harness === agent.id))
  const name = (id: string) => agents.find((agent) => agent.id === id)?.display ?? id
  if (!lines.length && !without.length && !note && !children) return null
  return (
    <Part id="agents" title="Agents">
      <ul aria-label="Agents" className="grid gap-2">
        {lines.map((line) => (
          <li key={line.harness} data-agent-line={line.harness} className="flex min-h-9 items-center gap-2.5">
            <HarnessIcon harness={line.harness} className="size-[18px] shrink-0 text-foreground" />
            <span className="min-w-0 flex-1 text-sm text-foreground">{name(line.harness)}<span className={`block text-[13px] ${line.warn ? "text-warning-foreground" : "text-muted-foreground"}`}>{line.text}</span></span>
            {line.onToggle && line.press
              ? <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} aria-label={line.label} data-focus-key={`agent-switch:${line.harness}`} disabled={busy} onClick={line.onToggle}>{line.press}</Button>
              : line.onToggle
              ? <PanelSwitch checked={line.on} allowedOnly={line.idle} profilesUnread={Boolean(profilesError)} label={line.label} focusKey={`agent-switch:${line.harness}`} disabled={busy} onChange={line.onToggle} />
              : <span role="img" aria-label={line.fixed ?? "Packdeck cannot switch this"} title={line.fixed ?? "Packdeck cannot switch this"} className="shrink-0"><LockIcon aria-hidden="true" className="size-3.5" /></span>}
          </li>
        ))}
        {without.map((agent) => (
          <li key={agent.id} className="flex min-h-9 items-center gap-2.5">
            <HarnessIcon harness={agent.id} className="size-[18px] shrink-0 opacity-40 grayscale" />
            <span className="min-w-0 flex-1 text-sm">{agent.display}</span>
            <span>Not there</span>
          </li>
        ))}
      </ul>
      {note ? <p>{note}</p> : null}
      {children}
    </Part>
  )
}

// A profile that holds the whole pack brings this item with it, so it needs no adding there.
export const holdsMember = (profile: Profile, packId: string, own: (member: Member) => boolean) =>
  profile.members.some((member) => own(member) || (isWholePackMember(member) && member.packId === packId))

// What an item of a pack says while the profiles cannot be read: neither on nor off.
export const PROFILES_UNREAD = { title: "Can't tell whether it is on", detail: "Your profiles could not be read." }

// How to turn on an item of a pack that no profile which is on brings to the agents.
export function howToTurnOn(holders: Profile[]) {
  if (!holders.length) return "Add it to a profile that is on to use it."
  if (holders.some((profile) => profile.on)) return undefined
  const names = wordList(holders.map((profile) => profile.name))
  return holders.length === 1 ? `Your ${names} profile holds it. Turn that profile on to use it.` : `Your ${names} profiles hold it. Turn one of them on to use it.`
}

export type ProfileLine = { profile: Profile; holds: boolean; add?: () => void; focusKey?: string; why?: string }

export function ProfilesPart({ lines }: { lines: ProfileLine[] }) {
  const { state } = usePanel()
  const busy = state.busy || state.readerRefreshing
  if (!lines.some((line) => line.holds || line.add || line.why)) return null
  const holders = lines.filter((line) => line.holds).map((line) => line.profile.name)
  return (
    <Part id="profiles" title="Profiles" note={holders.join(", ") || "None yet"}>
      <ul aria-label="Profiles" className="grid gap-1">
        {lines.map(({ profile, holds, add, focusKey, why }) => holds || add || why ? (
          <li key={profile.name} className="flex min-h-9 items-center gap-2.5">
            <span className="min-w-0 flex-1 text-sm text-foreground">{profile.name}<span className="block text-[13px] text-muted-foreground">{profile.on ? "On" : "Off"}</span></span>
            {holds ? <span className="flex items-center gap-1.5"><CheckIcon aria-hidden="true" className="size-4" />In it</span>
              : add ? <Button variant="outline" className={SMALL} aria-label={`Add to ${profile.name}`} data-focus-key={focusKey} disabled={busy} onClick={add}><PlusIcon data-icon="inline-start" />Add</Button>
              : <span className="max-w-[55%] text-right">{why}</span>}
          </li>
        ) : null)}
      </ul>
    </Part>
  )
}

const FIRST_TAGS = 12

function Tags({ tagKey }: { tagKey: string }) {
  const { state, tags, actions } = usePanel()
  const [draft, setDraft] = React.useState("")
  const [all, setAll] = React.useState(false)
  const own = tags[tagKey] ?? []
  const has = new Set(own.map((tag) => tag.toLowerCase()))
  const others = React.useMemo(() => [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)), [tags]).filter((tag) => !has.has(tag.toLowerCase()))
  const busy = state.busy
  return (
    <>
      {own.length ? (
        <ul aria-label="Tags" className="flex flex-wrap gap-1.5">
          {own.map((tag) => (
            <li key={tag}>
              <Badge variant="outline" className={`h-7 max-w-full gap-1.5 pr-0.5 text-[13px] ${tagBadgeClass(tag)}`}>
                <TagIcon className="size-3" /><span className="truncate">{tag}</span>
                <button type="button" aria-label={`Remove tag ${tag}`} disabled={busy} data-focus-key={`tag-remove:${tag}`} onClick={() => actions.setSkillTags(tagKey, own.filter((item) => item !== tag))} className="grid size-6 place-items-center rounded-full hover:bg-background/40 focus-visible:outline-2 focus-visible:outline-ring"><XIcon className="size-3" /></button>
              </Badge>
            </li>
          ))}
        </ul>
      ) : <p>No tags yet. Type one to add it.</p>}
      <form className="flex items-center gap-2" onSubmit={(event) => {
        event.preventDefault()
        const added = draft.split(",").map((tag) => tag.trim()).filter(Boolean)
        if (!added.length) return
        actions.setSkillTags(tagKey, [...own, ...added])
        setDraft("")
      }}>
        <Input aria-label="Add tag" placeholder="Such as docs, tests" className="h-[30px] min-w-0 flex-1 text-[13px]" data-focus-key="tag-input" value={draft} disabled={busy} onChange={(event) => setDraft(event.target.value)} />
        <Button type="submit" variant="outline" className={SMALL} disabled={busy || !draft.trim()}>Add tag</Button>
      </form>
      {others.length ? (
        <div role="group" aria-label="Tags you already use" className="flex flex-wrap gap-1.5">
          {(all ? others : others.slice(0, FIRST_TAGS)).map((tag) => (
            <Button key={tag} type="button" variant="outline" disabled={busy} onClick={() => actions.setSkillTags(tagKey, [...own, tag])} className="h-7 max-w-full rounded-full px-2.5 text-[13px] font-normal"><span className="truncate">{`+ ${tag}`}</span></Button>
          ))}
          {!all && others.length > FIRST_TAGS ? <Button type="button" variant="ghost" className="h-7 rounded-full px-2.5 text-[13px]" onClick={() => setAll(true)}>{`Show all ${others.length}`}</Button> : null}
        </div>
      ) : null}
    </>
  )
}

export function TagsPart({ tagKey }: { tagKey: string }) {
  const own = usePanel().tags[tagKey] ?? []
  return <Part id="tags" title="Tags" note={own.join(", ")}><Tags key={tagKey} tagKey={tagKey} /></Part>
}

// Where an item came from: its pack, with what a person can do to all of it, then the item's own file.
export function SourcePart({ packId, skills = false, title = "Where it came from", note, children }: { packId: string; skills?: boolean; title?: string; note?: string; children: React.ReactNode }) {
  return <Part id="files" title={title} note={note}><div className="pb-1.5"><PackCare packId={packId} skills={skills} /></div>{children}</Part>
}

export function DuplicateBox({ duplicate, fixable = duplicate?.status === "active-duplicate" }: { duplicate: DuplicateStatus | undefined; fixable?: boolean }) {
  const { state, actions } = usePanel()
  if (!duplicate || duplicate.status === "unique") return null
  return (
    <StateBox tone={duplicate.status === "symlink-alias" ? "plain" : "warn"} testId="duplicate-status" title={duplicateLabel(duplicate)} detail={duplicate.detail}>
      {fixable ? <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} data-focus-key="panel-deduplicate" disabled={state.busy} onClick={actions.runDeduplicate}><GitCompareIcon data-icon="inline-start" />Deduplicate</Button> : null}
    </StateBox>
  )
}
