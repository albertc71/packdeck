// Create: threads that build a skill or plugin with AI, review a link or folder, or mix profiles. Every request is
// shown whole before it is copied, every reply is pasted back and checked by the engine, and nothing is saved while a
// blocker stands. The panel itself reaches no network: a link is fetched by the engine through the request table.
import { joinNotices } from "./notice-rule"
import * as React from "react"

import { ChevronDownIcon, ChevronRightIcon, FileIcon, LinkIcon, MessageSquareIcon, PlusIcon, ShuffleIcon, SparklesIcon, TagIcon, Trash2Icon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import { RouteChoicePanel, SourceChoicePanel, useCodePlugins, type RouteChoice, type SourceChoice } from "./code-choices"
import { count, isWholePackMember, OPEN_DRAFT, request, timeLeft, type DraftSummary } from "./model"
import { modLabel, modLine } from "./mods-model"
import { usePanel, type Compose, viewOn } from "./panel-state"
import { saveAllowed } from "./save-rule"
import { routeLabel, type SendRoute } from "./send-rule"
import { DiffCard } from "./improve-diff"
import { Ask } from "./ask"
import { AskPackdeck } from "./ask-packdeck"
import { Organizer } from "./organizer"
import { SendControls } from "./send-controls"
import { draftSending, SendCard } from "./live-reply"
import { Cap, ListPane, Note, Row, Rows } from "./parts"
import { HARNESSES } from "../../../src/harness-registry"
import { ignoredLinkPartNotice } from "../../../src/ignored-link-part"
import { SafetyFindings, SideDrawer } from "./safety-drawer"
import type { ReachCard } from "../../../src/checks"
import type { DraftMod } from "../../../src/import-draft"
import { CapabilityReach } from "./reach-card"

export const AGENT_CHOICES = HARNESSES.filter((agent) => agent.profile !== "none").map((agent) => [agent.id, agent.display] as const)
const KIND_LABEL: Record<DraftSummary["kind"], string> = { build: "Build", import: "Review", mix: "Mix" }
const STATUS_LABEL: Record<DraftSummary["status"], string> = {
  staging: "Staging", cancelling: "Cancelling", failed: "Failed", waiting: "Waiting for reply", ready: "Ready to save",
  blocked: "Blocked", saved: "Saved", cancelled: "Cancelled", expired: "Expired",
}
const COMPOSE: Array<[Compose, string, React.ComponentType]> = [
  ["build-skill", "Build skill", SparklesIcon],
  ["build-plugin", "Build plugin", SparklesIcon],
  ["review", "Review link or folder", LinkIcon],
  ["mix", "Mix profile", ShuffleIcon],
  ["organize", "Organize library", TagIcon],
  ["ask", "Ask", SparklesIcon],
  ["plan", "Ask Packdeck", MessageSquareIcon],
]
// A path on this computer is staged as a folder; anything else is a link the engine fetches. A path relative to the
// current folder is not one: the engine's process has no folder the person chose.
const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])/

type RequestMessage = { role: "request"; at: number; kind: string; prompt: { id: string; version: number }; sha256: string; revision?: string; bytes: number; text: string; sendSystem?: { version: number; text: string }; sendAgent?: { version: number; text: string }; shared: { path: string; bytes: number }[]; omitted: { path: string; reason: string }[]
  // What the request was rendered from and the agents a Send may take it to; a request kept before Send has neither.
  ask?: { text?: string; fix?: boolean; revise?: boolean; review?: string }; sendable?: string[]
}
type Message = RequestMessage
  | { role: "reply"; at: number; kind: "reply" | "security" | "compatibility"; text: string; accepted: boolean; error?: string; thinking?: string; partial?: true }
  | { role: "event"; at: number; text: string }
type Thread = { id: string; kind: DraftSummary["kind"]; title: string; closed?: { how: string; text: string }; messages: Message[] }
type Finding = { rule: string; severity: "blocker" | "warning"; file: string | null; line: number | null; message: string; blocking?: boolean; source?: "ai" }
type Checks = {
  findings: Finding[]; aiFindings: Finding[]; blockers: number; warnings: number; blocked: boolean
  reach?: ReachCard
  compatibility?: { agents: Array<{ agent: string; label: string; works: "yes" | "partial" | "no" }> }
  aiCompatibility: Array<{ agent: string; works: "yes" | "partial" | "no"; notes: string }>
}

export const statusLine = (d: DraftSummary) => [KIND_LABEL[d.kind], STATUS_LABEL[d.status], routeLabel(d.route), OPEN_DRAFT.has(d.status) ? timeLeft(d.expires) : ""].filter(Boolean).join(" · ")
const bytes = (n: number) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`)
const WORKS = { yes: "Works", partial: "Partly", no: "Does not work" } as const

export function Studio() {
  const { state, actions } = usePanel()
  const rows = state.drafts.map((d) => (
    <Row key={d.id} selected={state.thread === d.id} title={d.title || KIND_LABEL[d.kind]} sub={state.sending[d.id] ? `Sending · ${statusLine(d)}` : statusLine(d)} focusKey={`thread:${d.id}`} onSelect={() => actions.openThread(d.id)} />
  ))
  return (
    <>
      {/* At 900 px and below the list folds into the Threads menu above the thread. */}
      <div className="contents max-[900px]:hidden">
        <ListPane head={
          <div className="flex items-center gap-2">
            <Cap>Threads</Cap>
            <Button variant="outline" size="sm" className="ml-auto" data-focus-key="new-thread" onClick={() => actions.studio()}><PlusIcon data-icon="inline-start" />New thread</Button>
          </div>
        }>
          {rows.length ? <Rows label="Threads" shows="threads">{rows}</Rows> : <div className="p-3"><Note>Your drafts and replies will appear here.</Note></div>}
        </ListPane>
      </div>
      <div className="detail flex min-h-0 min-w-0 flex-1 flex-col overflow-auto px-[18px] py-3.5">
        <div className="mb-3 hidden items-center gap-2 max-[900px]:flex">
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="outline" size="sm" />}>
              Threads<span className="font-mono text-[11px] text-muted-foreground">{state.drafts.length}</span>{draftSending(state).length ? <span className="text-[11px] text-muted-foreground">Sending</span> : null}<ChevronDownIcon data-icon="inline-end" />
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-72">
              <DropdownMenuItem onClick={() => actions.studio()}><PlusIcon />New thread</DropdownMenuItem>
              {state.drafts.map((d) => (
                <DropdownMenuItem key={d.id} onClick={() => actions.openThread(d.id)} className="flex-col items-start gap-0">
                  <span className="max-w-full font-semibold [overflow-wrap:anywhere]">{d.title || KIND_LABEL[d.kind]}</span>
                  <span className="max-w-full text-xs text-muted-foreground">{state.sending[d.id] ? `Sending · ${statusLine(d)}` : statusLine(d)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {state.thread ? <ThreadView key={state.thread} id={state.thread} /> : <Composer />}
      </div>
    </>
  )
}

export function AddPackReview() {
  const { state } = usePanel()
  return state.addThread ? <ThreadView key={state.addThread} id={state.addThread} addOnly /> : <Composer addOnly />
}

function Composer({ addOnly = false }: { addOnly?: boolean }) {
  const { state, set, run, profiles, profilesError } = usePanel()
  const mixOn = viewOn(state.data, "mix-with-ai")
  // Ask Packdeck is a thread here only when Settings chose Create for it; otherwise it docks beside every view.
  const planOn = state.data?.askPanel === "studio" && viewOn(state.data, "ask-packdeck")
  const busy = state.busy, mode = addOnly ? "review" : (state.compose === "mix" && !mixOn) || (state.compose === "plan" && !planOn) ? "build-skill" : state.compose
  const [words, setWords] = React.useState("")
  const choices = AGENT_CHOICES.filter(([id]) => !state.data?.pluginsOff?.includes(`agent:${id}`))
  const [excluded, setExcluded] = React.useState<string[]>([])
  const agents = choices.map(([id]) => id).filter((id) => !excluded.includes(id))
  const [source, setSource] = React.useState("")
  const [mixName, setMixName] = React.useState("")
  const [mixFrom, setMixFrom] = React.useState<string[]>([])
  const [catalog, setCatalog] = React.useState<{ source: string; entries: Array<{ name: string; description: string; stageable: boolean; refused: string | null }> } | null>(null)

  const parsers = useCodePlugins("source", mode === "review")
  const [parser, setParser] = React.useState("")
  const [chosen, setChosen] = React.useState<{ link: string; choice: SourceChoice } | null>(null)
  // A chosen parser stays chosen when its approval or the list goes: the link never falls back to Packdeck by itself.
  const unavailable = parser !== "" && !parsers.includes(parser)
  const reading = parser
  // A choice stands only for the link and parser it was made for.
  const named = chosen && !unavailable && chosen.link === source.trim() && chosen.choice.plugin.id === reading ? chosen.choice : null
  const stageLink = (link: string, entry?: string, code?: { parser: string; destination: string }) => void run(async () => {
    const started = await request("packdeck.draft.import", { source: link, ...(entry ? { entry } : {}), ...code })
    if (started?.kind === "catalog") { setCatalog(started); return }
    setCatalog(null)
    set(addOnly ? { addThread: started.id } : { thread: started.id })
  }, "Staging link for review")
  const submit = () => {
    if (mode === "build-skill" || mode === "build-plugin") {
      void run(async () => {
        if (!words.trim()) throw new Error("Say what the skill or plugin should do.")
        if (!agents.length) throw new Error("Choose at least one enabled agent.")
        const draft = await request("packdeck.draft.build", { text: words, agents, kind: mode === "build-skill" ? "skill" : "plugin" })
        await request("packdeck.draft.request", { id: draft.id })
        set({ thread: draft.id })
      }, mode === "build-skill" ? "Creating skill request" : "Creating plugin request")
    } else if (mode === "review") {
      const link = source.trim()
      if (!link) { set({ error: "Paste a link or a folder path." }); return }
      if (reading && LOCAL_PATH.test(link)) { set({ error: "A parser reads links only. Choose Packdeck to review a folder." }); return }
      if (unavailable) { set({ error: `${reading} is not available. Choose how to read the link.` }); return }
      if (LOCAL_PATH.test(link)) void run(async () => { const draft = await request("packdeck.draft.folder", { path: link }); set(addOnly ? { addThread: draft.id } : { thread: draft.id }) }, "Staging folder for review")
      else if (reading) void run(async () => { setChosen(null); setChosen({ link, choice: await request("packdeck.source.choose", { source: link, parser: reading }) }) }, "Checking link parser")
      else stageLink(link)
    } else {
      void run(async () => {
        if (!mixName.trim()) throw new Error("Name the new profile.")
        const draft = await request("packdeck.draft.mix", { name: mixName.trim(), profiles: mixFrom })
        if (words.trim()) await request("packdeck.draft.request", { id: draft.id, text: words })
        set({ thread: draft.id })
      }, "Staging profile mix")
    }
  }
  const building = mode === "build-skill" || mode === "build-plugin"
  const modes = (
    <div role="group" aria-label="What to start" className="flex flex-wrap gap-1.5">
        {COMPOSE.filter(([id]) => (id !== "mix" || mixOn) && (id !== "plan" || planOn)).map(([id, label, Icon]) => (
          <Button key={id} type="button" variant="outline" size="sm" className="aria-pressed:border-brand-border aria-pressed:bg-brand-soft aria-pressed:text-brand-foreground" aria-pressed={mode === id} data-focus-key={`compose:${id}`} onClick={() => set({ compose: id })}>
            <Icon data-icon="inline-start" />{label}
          </Button>
        ))}
      </div>
  )
  if (mode === "organize" || mode === "ask" || mode === "plan") {
    return (
      <div className="flex max-w-[760px] flex-col gap-3.5">
        {modes}
        {mode === "ask" ? <Ask /> : mode === "plan" ? <AskPackdeck /> : <Organizer />}
      </div>
    )
  }
  return (
    <form aria-label="New thread" className="flex max-w-[760px] flex-col gap-4" onSubmit={(e) => { e.preventDefault(); submit() }}>
      {!addOnly ? modes : null}
      {mode === "review" ? (
        <div className="flex flex-col gap-1.5 text-xs font-medium">
          <label htmlFor="input-source">Link or folder</label>
          <div className="flex gap-2">
            <Input id="input-source" autoFocus placeholder="GitHub link, archive link or local folder" value={source} disabled={busy} onChange={(e) => setSource(e.target.value)} />
            {window.packdeckPickDirectory ? <Button type="button" variant="outline" disabled={busy} onClick={() => void window.packdeckPickDirectory?.().then((path) => { if (path) setSource(path) }).catch((error) => set({ error: String(error) }))}>Browse folder</Button> : null}
          </div>
          <span className="font-normal text-muted-foreground">Packdeck downloads linked files or reads a local folder. Review the checks and choose what to save to your library.</span>
        </div>
      ) : null}
      {mode === "review" && (parsers.length || reading) ? (
        <label className="flex flex-col gap-1.5 text-xs font-medium">
          Read the link with
          <NativeSelect size="sm" value={reading} disabled={busy} onChange={(e) => { setParser(e.target.value); setCatalog(null) }}>
            <NativeSelectOption value="">Packdeck</NativeSelectOption>
            {parsers.map((id) => <NativeSelectOption key={id} value={id}>{id}</NativeSelectOption>)}
            {unavailable ? <NativeSelectOption value={reading}>{`${reading} (not available)`}</NativeSelectOption> : null}
          </NativeSelect>
        </label>
      ) : null}
      {mode === "mix" ? (
        <>
          <label className="flex flex-col gap-1.5 text-xs font-medium">
            New profile name
            <Input autoFocus value={mixName} disabled={busy} onChange={(e) => setMixName(e.target.value)} />
          </label>
          <fieldset className="flex flex-col gap-1.5 text-xs">
            <legend className="mb-1.5 font-medium">Mix from these profiles</legend>
            {profiles.length ? profiles.map((p) => (
              <label key={p.name} className="flex items-center gap-2">
                <Checkbox checked={mixFrom.includes(p.name)} disabled={busy} onCheckedChange={(on) => setMixFrom(on ? [...mixFrom, p.name] : mixFrom.filter((n) => n !== p.name))} />
                {p.name}<span className="text-muted-foreground">{count(p.members.length, "member")}</span>
              </label>
            )) : <span className="text-muted-foreground">{profilesError ? "Your profiles could not be read." : "Create a profile first."}</span>}
          </fieldset>
        </>
      ) : null}
      {mode !== "review" ? (
        <label className="flex flex-col gap-1.5 text-xs font-medium">
          {building ? "What should it do?" : "What should the new profile be for? (optional)"}
          <Textarea autoFocus={building} rows={5} value={words} disabled={busy} onChange={(e) => setWords(e.target.value)}
            placeholder={building ? "Describe the task and the result you want" : "Describe the work the profile is for"} />
        </label>
      ) : null}
      {building ? (
        <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
          <legend className="mb-1.5 font-medium">For agents</legend>
          {choices.map(([id, label]) => (
            <label key={id} className="flex items-center gap-2">
              <Checkbox checked={agents.includes(id)} aria-label={label} disabled={busy} onCheckedChange={(on) => setExcluded((current) => on ? current.filter((agent) => agent !== id) : [...current, id])} />{label}
            </label>
          ))}
          {choices.length === 0 ? <p className="text-muted-foreground">Switch an agent on in Plugins before making a request.</p> : null}
        </fieldset>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" variant="brand" data-focus-key="start-thread" disabled={busy || (building && agents.length === 0)}>{mode === "review" ? reading ? "Show destination" : "Stage for review" : building ? "Make request" : "Stage mix"}</Button>
      </div>
      {mode === "review" && named ? <SourceChoicePanel choice={named} busy={busy} onFetch={() => { setChosen(null); stageLink(source.trim(), undefined, { parser: named.plugin.id, destination: named.destination }) }} /> : null}
      {catalog ? (
        <Card size="sm" className="gap-2 px-3.5 py-3">
          <Cap>{`This link lists ${count(catalog.entries.length, "entry")}`}</Cap>
          {catalog.entries.map((entry) => (
            <div key={entry.name} className="flex items-center gap-2 text-xs">
              <div className="min-w-0 flex-1"><b>{entry.name}</b><div className="text-muted-foreground">{entry.refused ?? entry.description}</div></div>
              <Button type="button" size="sm" variant="outline" disabled={busy || !entry.stageable} onClick={() => stageLink(catalog.source, entry.name)}>Review</Button>
            </div>
          ))}
        </Card>
      ) : null}
      {building ? <Note>Review the request before you send it to an agent, or copy it and paste the reply here.</Note> : null}
    </form>
  )
}

function ThreadView({ id, addOnly = false }: { id: string; addOnly?: boolean }) {
  const { state, set, run, actions, forgetDescriptions } = usePanel()
  const busy = state.busy
  const summary = state.drafts.find((d) => d.id === id)
  const [thread, setThread] = React.useState<Thread | null>(null)
  const [draft, setDraft] = React.useState<any>(null)
  const [asking, setAsking] = React.useState<string | null>(null)
  const [saved, setSaved] = React.useState<{ id?: string; name?: string; libraryOnly?: boolean } | null>(null)
  // The preview hash of the comparison on screen; Save of a copy waits for it to match the preview being saved.
  const [comparedHash, setComparedHash] = React.useState<string | null>(null)
  const waiting = React.useRef(false)
  const open = summary ? OPEN_DRAFT.has(summary.status) : false

  // Each answer the panel gets reads the list again; the thread and its draft are read again with it.
  React.useEffect(() => {
    let live = true
    void (async () => {
      const t = await request("packdeck.thread.get", { id }).catch(() => null)
      let d: any = null
      if (open && summary?.status !== "staging" && summary?.status !== "cancelling") {
        // What a recovery that this background read ran left alone is shown even when the view has changed since.
        const answer = await (window.packdeckRequestWithNotes?.("packdeck.draft.inspect", { id }) ?? request("packdeck.draft.inspect", { id }).then((value) => ({ ok: true, value, notes: [] as string[] }))).catch(() => null)
        if (answer?.notes?.length) set((s) => ({ notice: joinNotices(s.notice, ...answer.notes) }))
        d = answer?.ok ? answer.value : null
      }
      if (live) { setThread(t); setDraft(d) }
    })()
    return () => { live = false }
  }, [id, state.drafts])

  // Wait for the import session even if the files are already in and its advisory review is still running.
  React.useEffect(() => {
    if (summary?.kind !== "import" || !open || waiting.current) return
    waiting.current = true
    void request("packdeck.draft.wait", { id }).catch(() => undefined).finally(() => { waiting.current = false; void actions.refreshDrafts() })
  }, [id, summary?.kind, open])

  if (!summary) return <Note>This thread is gone.</Note>
  const messages = thread?.messages ?? []
  const lastRequest = [...messages].reverse().find((m): m is RequestMessage => m.role === "request")
  const preview = summary.kind === "build" ? draft?.preview : draft
  const checks: Checks | null = preview?.checks ?? null
  // The request waiting for a paste: a build's first or a mix's until a reply is checked, else the one asked for.
  const pasteFor = asking ?? (summary.status === "waiting" && lastRequest && summary.kind !== "import" ? lastRequest.kind : null)
  const asked = pasteFor ? [...messages].reverse().find((m): m is RequestMessage => m.role === "request" && m.kind === pasteFor) : undefined
  // A running Send belongs to the request it carried, found by its digest, however the person came back to the thread.
  // That Send's result stays under the same request after the paste controls go.
  const sendRequest = state.sending[id]?.request ?? state.sent[id]?.request
  const sentMessage = sendRequest ? messages.find((m): m is RequestMessage => m.role === "request" && m.sha256 === sendRequest) : undefined
  const shown = state.sending[id] && sentMessage ? sentMessage : asked

  const ask = (input: Record<string, unknown>, kind: string) => void run(async () => {
    await request("packdeck.draft.request", { id, ...input })
    setAsking(kind)
  }, "Preparing AI request")
  // Saving adds files to the library, so descriptions read before it are forgotten, as Scan does. A build sends the
  // hash of the preview on screen, so the engine refuses Save if another reply was checked after the person reviewed.
  const save = () => void run(async () => {
    const result = await request("packdeck.draft.confirm", summary.kind === "build" ? { id, hash: preview?.hash } : { id })
    forgetDescriptions(); setSaved(result)
  }, summary.kind === "mix" ? "Saving profile" : "Saving to library")

  return (
    <div className="flex max-w-[860px] flex-col gap-3.5">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{summary.title || KIND_LABEL[summary.kind]}</h2>
          <div className="sub text-xs text-muted-foreground">{statusLine(summary)}</div>
        </div>
        {open && summary.status !== "staging" && summary.status !== "cancelling" ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => request("packdeck.draft.cancel", { id }), "Cancelling draft")}><XIcon data-icon="inline-start" />Cancel draft</Button>
        ) : null}
        <Button variant="outline" size="sm" aria-label="Delete thread" disabled={busy} onClick={() => void run(async () => { await request("packdeck.thread.delete", { id }); set(addOnly ? { addThread: "" } : { thread: "" }) }, "Deleting thread")}>
          <Trash2Icon data-icon="inline-start" />Delete
        </Button>
      </div>

      {summary.status === "staging" || summary.status === "cancelling" ? (
        <Card size="sm" className="flex-row items-center gap-2.5 px-3.5 py-3 text-xs">
          <Spinner className="size-4" />
          <span className="flex-1">{summary.status === "staging" ? "Downloading and checking the files. Nothing runs and nothing is saved yet." : "Cancelling…"}</span>
          <Button variant="outline" size="sm" disabled={summary.status === "cancelling"} onClick={() => void request("packdeck.draft.cancel", { id }).catch(() => undefined).finally(() => void actions.refreshDrafts())}>Cancel</Button>
        </Card>
      ) : null}

      {/* Only the checked request is put away: another one asked for while its Send ran stays chosen. */}
      {shown ? <RequestCard id={id} message={shown} onChecked={() => setAsking((now) => (now === shown.kind ? null : now))} /> : null}
      {sentMessage ? <SendCard id={id} request={sentMessage.sha256} of={shown?.sha256 !== sentMessage.sha256 ? sentMessage.prompt.id : undefined} /> : null}

      {summary.kind === "mix" && open && draft && !shown ? <MixAsk onAsk={(text) => ask({ text }, "mix")} busy={busy} /> : null}

      {/* The app's own build flow asks for the first request as it stages; a build the packdeck command staged has none yet. */}
      {summary.kind === "build" && summary.status === "waiting" && !lastRequest && !shown ? (
        <Card size="sm" className="flex-row items-center gap-2.5 px-3.5 py-3 text-xs">
          <span className="flex-1">No request has been shown for this build yet. Show it to copy it to an AI, then paste the reply here.</span>
          <Button size="sm" disabled={busy} onClick={() => ask({}, "build")}>Show request</Button>
        </Card>
      ) : null}

      {summary.kind === "build" && open && draft?.improvedFrom && preview?.hash ? <DiffCard id={id} hash={preview.hash} onShown={setComparedHash} /> : null}

      {(checks || (summary.kind === "mix" && draft)) && open ? (
        <ReviewCard id={id} kind={summary.kind} draft={draft} checks={checks} busy={busy}
          compared={!draft?.improvedFrom || comparedHash === preview?.hash}
          onFiles={() => actions.openDraftFiles(id, summary.title || KIND_LABEL[summary.kind])}
          onAsk={ask} onSave={save} />
      ) : null}

      {summary.status === "saved" ? <SavedCard saved={saved} text={thread?.closed?.text ?? "Saved"} addOnly={addOnly} /> : null}

      {messages.length ? (
        <section aria-label="Thread history" className="flex flex-col gap-1.5">
          <Cap>History</Cap>
          <ol className="m-0 flex list-none flex-col gap-1 p-0 text-xs">
            {messages.map((m, i) => (
              <li key={i} className="rounded-md bg-muted px-2.5 py-1.5">
                {m.role === "request" ? (
                  <details><summary className="cursor-pointer">{`Request ${m.prompt.id} v${m.prompt.version} · ${bytes(m.bytes)} · sha256 ${m.sha256.slice(0, 12)}…`}</summary><pre className="mt-1.5 max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{m.text}</pre></details>
                ) : m.role === "reply" ? (
                  <details><summary className="cursor-pointer">{m.accepted ? `${m.kind === "reply" ? "Reply" : `AI ${m.kind} review`} checked` : m.partial ? `Partial ${m.kind === "reply" ? "reply" : `AI ${m.kind} review`}, never checked: ${m.error ?? ""}` : `${m.kind === "reply" ? "Reply" : `AI ${m.kind} review`} refused: ${m.error ?? ""}`}</summary>
                    {m.thinking ? <details className="mt-1.5"><summary className="cursor-pointer text-muted-foreground">Thinking</summary><pre className="mt-1.5 max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{m.thinking}</pre></details> : null}
                    <pre className="mt-1.5 max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{m.text}</pre></details>
                ) : <span className="text-muted-foreground">{m.text}</span>}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </div>
  )
}

// The request exactly as it leaves: its prompt and version, size, digest, the files it carries and its whole text.
function RequestCard({ id, message, onChecked }: { id: string; message: RequestMessage; onChecked: () => void }) {
  const { state, set, run, actions, recentRoutes } = usePanel()
  // The pasted text belongs to the request it was pasted for: it is read only while that digest and revision are shown,
  // so a refreshed request never renders, or checks, an earlier reply.
  const pasteKey = `${message.sha256}:${message.revision ?? ""}`
  const [pasted, setPasted] = React.useState({ key: pasteKey, text: "" })
  // Showing a different request discards the stored text, so returning to an earlier one does not revive it.
  if (pasted.key !== pasteKey) setPasted({ key: pasteKey, text: "" })
  const reply = pasted.key === pasteKey ? pasted.text : ""
  const setReply = (text: string) => setPasted({ key: pasteKey, text })
  const sendable = Boolean(message.ask && message.sendable?.length)
  React.useEffect(() => { if (sendable) void actions.loadRoutes() }, [sendable])
  const sending = state.sending[id]
  // A code route takes build, fix, review and mix requests, so a revise request offers none.
  const codeRoutes = useCodePlugins("route", sendable && !message.ask?.revise)
  const [routeChoice, setRouteChoice] = React.useState<RouteChoice | null>(null)
  React.useEffect(() => setRouteChoice(null), [message.sha256])
  const send = (route: SendRoute, code?: { route: string; destination: string }) => void actions.send(id, message, route, code).then((checked) => { if (checked) onChecked() })
  const chooseRoute = (route: string) => void run(async () => {
    setRouteChoice(null)
    const choice: RouteChoice = await request("packdeck.route.choose", { id, route, ...message.ask })
    if (choice.request !== message.sha256) throw new Error("The request changed since it was shown. Show it again.")
    setRouteChoice(choice)
  }, "Checking AI route")
  const copy = async () => {
    try { await navigator.clipboard.writeText(message.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const review = message.kind === "security" || message.kind === "compatibility"
  const check = () => void run(async () => {
    if (!reply.trim()) throw new Error("Paste the AI's reply first.")
    if (review) await request("packdeck.draft.check", { id, review: { kind: message.kind, reply } })
    else await request("packdeck.draft.validate", { id, reply, revise: message.ask?.revise === true, request: message.sha256, revision: message.revision, text: message.ask?.text })
    setReply("")
    onChecked()
  }, "Checking AI reply")
  return (
    <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Cap>Request</Cap>
        <Badge variant="secondary" className="font-mono text-[10.5px]">{`${message.prompt.id} v${message.prompt.version}`}</Badge>
        <span className="text-xs text-muted-foreground">{bytes(message.bytes)}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SendControls message={message} routes={state.routes} routesError={state.routesError} recentRoutes={recentRoutes}
            sending={Boolean(sending)} disabled={state.busy} onSend={send} onCopy={() => void copy()} codeRoutes={codeRoutes} onChoose={chooseRoute} />
        </div>
      </div>
      {routeChoice && !sending ? (
        <RouteChoicePanel choice={routeChoice} busy={state.busy} onCancel={() => setRouteChoice(null)}
          onSend={() => {
            setRouteChoice(null)
            send({ agent: routeChoice.agent, label: routeLabel(routeChoice.backend), route: routeChoice.backend, state: "ready", model: routeChoice.model }, { route: routeChoice.plugin.id, destination: routeChoice.destination })
          }} />
      ) : null}
      <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${message.sha256}`}</div>
      <div className="text-xs">
        <b>What leaves: </b>
        {message.shared.length ? `this text and ${count(message.shared.length, "file")} shown inside it` : "this text only; no files"}
        {message.shared.length ? <ul className="mt-1 ml-4 list-disc font-mono text-[11px]">{message.shared.map((f) => <li key={f.path}>{`${f.path} · ${bytes(f.bytes)}`}</li>)}</ul> : null}
        {message.omitted.length ? (
          <details className="mt-1"><summary className="cursor-pointer">{`${count(message.omitted.length, "file")} left out`}</summary>
            <ul className="mt-1 ml-4 list-disc font-mono text-[11px]">{message.omitted.map((f) => <li key={f.path}>{`${f.path}: ${f.reason}`}</li>)}</ul>
          </details>
        ) : null}
      </div>
      <pre aria-label="Request text" tabIndex={0} className="max-h-[320px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap">{message.text}</pre>
      {message.sendSystem ? <details className="text-xs" open><summary className="cursor-pointer">{`Send also includes your system prompt v${message.sendSystem.version}`}</summary><pre className="mt-1.5 max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{message.sendSystem.text}</pre></details> : null}
      {message.sendAgent ? <details className="text-xs" open><summary className="cursor-pointer">{`A Send to Antigravity also adds your text v${message.sendAgent.version}`}</summary><pre className="mt-1.5 max-h-60 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{message.sendAgent.text}</pre></details> : null}
      <label className="flex flex-col gap-1.5 text-xs font-medium">
        Paste the reply
        <Textarea rows={5} value={reply} disabled={state.busy || Boolean(sending)} onChange={(e) => setReply(e.target.value)} placeholder="The AI's whole reply, unchanged" className="font-mono text-[11px]" />
      </label>
      <div><Button size="sm" data-focus-key="check-reply" disabled={state.busy || Boolean(sending)} onClick={check}>Check reply</Button></div>
    </Card>
  )
}

// A mix draft asks an AI to pick its members from the words given here; the picks can also be made by hand below.
function MixAsk({ onAsk, busy }: { onAsk: (text: string) => void; busy: boolean }) {
  const [words, setWords] = React.useState("")
  return (
    <form aria-label="Ask AI to pick" className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); onAsk(words) }}>
      <Input aria-label="What the profile is for" placeholder="What the new profile is for" className="h-8 flex-1 text-xs" value={words} disabled={busy} onChange={(e) => setWords(e.target.value)} />
      <Button type="submit" size="sm" variant="outline" disabled={busy || !words.trim()}>Ask AI to pick</Button>
    </form>
  )
}

const NO_CHECKS: Checks = { findings: [], aiFindings: [], blockers: 0, warnings: 0, blocked: false, aiCompatibility: [] }

function ReviewCard({ id, kind, draft, checks: report, busy, compared = true, onFiles, onAsk, onSave }: {
  compared?: boolean
  id: string; kind: DraftSummary["kind"]; draft: any; checks: Checks | null; busy: boolean
  onFiles: () => void; onAsk: (input: Record<string, unknown>, kind: string) => void; onSave: () => void
}) {
  const { run, packFor } = usePanel()
  const [revise, setRevise] = React.useState("")
  const [safetyOpen, setSafetyOpen] = React.useState(false)
  const checks = report ?? NO_CHECKS
  const preview = kind === "build" ? draft.preview : draft
  const choices: Array<{ code: string; label: string; detail: string }> = (preview?.choices ?? []).map((c: any) => (
    c.member ? { code: c.code, label: c.member.skillName ?? c.member.packId, detail: c.member.skillName ? `from ${packFor(c.member.packId)?.id ?? c.member.packId}` : "whole pack" } : { code: c.code, label: c.name, detail: c.folder || "top folder" }
  ))
  const [chosen, setChosen] = React.useState<string[]>(preview?.selection ?? choices.map((c) => c.code))
  const checkedSelection: string[] | null = kind === "build" ? null : preview?.selection ?? null
  // A checked reply or Check choices sets the selection after this card is drawn; the ticks follow what was checked.
  const selectionKey = JSON.stringify(checkedSelection)
  React.useEffect(() => { if (checkedSelection) setChosen(checkedSelection) }, [selectionKey])
  const choicesChecked = saveAllowed(kind, NO_CHECKS, checkedSelection, chosen)
  const canSave = compared && saveAllowed(kind, report, checkedSelection, chosen)
  const findings: Finding[] = [...checks.findings, ...checks.aiFindings, ...(kind === "import" ? draft.automaticSafety?.findings ?? [] : [])]
  const files = [...new Set(findings.map((f) => f.file ?? ""))]
  const commit = kind === "import" ? (draft.commit ? String(draft.commit).slice(0, 12) : draft.version ?? (draft.publicSource ? "" : "local folder, not pinned")) : ""
  return (
    <Card size="sm" aria-label="Review" className="gap-3 px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Cap>Review</Cap>
        {kind === "import" ? <span className="text-xs text-muted-foreground">{count(checks.blockers, "blocker")} · {count(checks.warnings, "warning")}</span> : <>
          <Badge variant={checks.blockers ? "warning" : "success"}>{count(checks.blockers, "blocker")}</Badge>
          <Badge variant="secondary">{count(checks.warnings, "warning")}</Badge>
        </>}
        {kind !== "mix" ? <Button className="ml-auto" variant="outline" size="sm" onClick={onFiles}><FileIcon data-icon="inline-start" />Open files</Button> : null}
      </div>
      {kind === "import" ? (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-muted-foreground">Source</dt><dd className="min-w-0"><span className="font-mono text-[11px] break-all">{draft.source}</span>{draft.ignoredLinkPart ? <p className="m-0 mt-0.5 wrap-anywhere">{ignoredLinkPartNotice(draft.ignoredLinkPart, draft)}</p> : null}</dd>
          <dt className="text-muted-foreground">Pinned version</dt><dd className="font-mono text-[11px]">{commit || "none"}</dd>
          <dt className="text-muted-foreground">License</dt>
          <dd>{draft.license ?? "No license found"}{draft.licenseExcerpt ? <details><summary className="cursor-pointer text-muted-foreground">License text</summary><pre className="mt-1 max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap">{draft.licenseExcerpt}</pre></details> : null}</dd>
        </dl>
      ) : kind === "build" ? (
        <div className="text-xs"><Badge variant="brand">{draft.improvedFrom && !draft.improvedFrom.contentReply ? "Local copy" : <><SparklesIcon />Built with AI</>}</Badge> <span className="text-muted-foreground">{`${preview?.name ?? ""}: ${preview?.description ?? ""}`}</span></div>
      ) : null}

      {kind === "import" ? <>
        <Button variant="ghost" size="sm" className="w-fit" onClick={() => setSafetyOpen(true)}>
          Safety check{findings.length ? ` (${findings.length})` : ""}<ChevronRightIcon data-icon="inline-end" />
        </Button>
        {safetyOpen ? <SideDrawer title="Safety check" onClose={() => setSafetyOpen(false)}>
          {draft.automaticSafety ? <p className="mb-3 text-xs text-muted-foreground">{draft.automaticSafety.message}</p> : null}
          {checks.reach ? <div className="mb-3 text-xs text-muted-foreground"><CapabilityReach reach={checks.reach} scope="This describes everything scanned in the draft, including items not chosen." /></div> : null}
          <SafetyFindings findings={findings} />
        </SideDrawer> : null}
      </> : <>
        {checks.reach ? (
          <section className="flex flex-col gap-1.5">
            <Cap>Safety check</Cap>
            <div className="rounded-md border px-2.5 py-2 text-xs text-muted-foreground"><CapabilityReach reach={checks.reach} scope="This describes everything scanned in the draft, including items not chosen." /></div>
          </section>
        ) : null}

        <section aria-label="Findings" className="flex flex-col gap-1.5">
          <Cap>Findings by file and line</Cap>
          {findings.length ? files.map((file) => (
            <div key={file} className="rounded-md border px-2.5 py-1.5 text-xs">
              <div className="font-mono text-[11px] font-semibold">{file || "Whole draft"}</div>
              <ul className="m-0 mt-1 flex list-none flex-col gap-1 p-0">
                {findings.filter((f) => (f.file ?? "") === file).map((f, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-1.5">
                    <Badge variant={f.severity === "blocker" && f.blocking !== false ? "warning" : "secondary"} className="text-[10.5px]">{f.severity === "blocker" ? (f.blocking === false ? "Blocker, not chosen" : "Blocker") : "Warning"}</Badge>
                    {f.line ? <span className="font-mono text-[11px]">{`line ${f.line}`}</span> : null}
                    <span className="font-mono text-[11px] text-muted-foreground">{f.rule}</span>
                    {f.source === "ai" ? <Badge variant="brand" className="text-[10.5px]">AI review</Badge> : null}
                    <span className="basis-full">{f.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )) : <span className="text-xs text-muted-foreground">No findings.</span>}
        </section>
      </>}

      {preview?.mods?.length ? (
        <section aria-label="Mods" className="flex flex-col gap-1.5 text-xs">
          <Cap>Mods</Cap>
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
            {(preview.mods as DraftMod[]).map((mod, i) => (
              <li key={i} className="flex items-baseline gap-2">
                <Badge variant={mod.problem ? "warning" : "secondary"}>{modLabel(mod)}</Badge>
                <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <b>{mod.plugin}</b> <span className="text-muted-foreground">{modLine(mod)}{mod.saved || mod.problem ? "" : ". Save leaves it out"}</span>
                  <details className="mt-0.5 text-muted-foreground">
                    <summary className="w-fit cursor-pointer">Details</summary>
                    <p className="m-0 mt-1">{preview.modWarning}</p>
                    {mod.note ? <p className="m-0 mt-1">{mod.note}.</p> : null}
                    {mod.declaredIn === "." ? null : <p className="m-0 mt-1">Declared in <span className="font-mono text-[11px] break-all">{mod.root === "." ? mod.declaredIn : `${mod.root}/${mod.declaredIn}`}</span></p>}
                  </details>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}


      {checks.compatibility?.agents?.length ? (
        <section aria-label="Works in" className="flex flex-col gap-1.5">
          <Cap>Works in</Cap>
          <div className="flex flex-wrap gap-1.5">
            {checks.compatibility.agents.map((a) => (
              <Badge key={a.agent} variant={a.works === "yes" ? "success" : a.works === "partial" ? "warning" : "secondary"}>{`${a.label}: ${WORKS[a.works]}`}</Badge>
            ))}
          </div>
          {checks.aiCompatibility.length ? (
            <ul className="m-0 ml-4 list-disc text-xs">{checks.aiCompatibility.map((n) => <li key={n.agent}>{`AI review, ${n.agent}: ${WORKS[n.works]}. ${n.notes}`}</li>)}</ul>
          ) : null}
        </section>
      ) : null}

      {kind !== "mix" ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <Cap className="mr-1">Ask an AI to review</Cap>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAsk({ review: "security" }, "security")}>AI security review</Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onAsk({ review: "compatibility" }, "compatibility")}>AI compatibility review</Button>
        </div>
      ) : null}

      {choices.length ? (
        <fieldset className="flex flex-col gap-1.5 text-xs">
          <legend className="mb-1.5"><Cap>{kind === "build" ? "Skills in this build (Save keeps every file)" : "Choose what to save"}</Cap></legend>
          {choices.map((c) => (
            <label key={c.code} className="flex items-center gap-2">
              {kind === "build" ? null : <Checkbox checked={chosen.includes(c.code)} disabled={busy} onCheckedChange={(on) => setChosen(on ? [...chosen, c.code] : chosen.filter((x) => x !== c.code))} />}
              <b>{c.label}</b><span className="text-muted-foreground">{c.detail}</span>
            </label>
          ))}
          {kind !== "build" && !choicesChecked ? (
            <div><Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => request("packdeck.draft.validate", { id, reply: { selection: chosen } }), "Checking draft choices")}>Check choices</Button></div>
          ) : null}
        </fieldset>
      ) : null}

      {kind === "build" && preview?.files?.length ? (
        <section aria-label="Files in this build" className="flex flex-col gap-1.5 text-xs">
          <Cap>Files in this build</Cap>
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {preview.files.map((f: { path: string; bytes: number }) => (
              <li key={f.path} className="flex gap-2"><span className="font-mono">{f.path}</span><span className="text-muted-foreground">{bytes(f.bytes)}</span></li>
            ))}
          </ul>
        </section>
      ) : null}

      {kind === "build" ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" disabled={busy || !checks.findings.length} onClick={() => onAsk({ fix: true }, "fix")}>Fix findings</Button>
          </div>
          <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); onAsk({ text: revise, revise: true }, "revise"); setRevise("") }}>
            <Input aria-label="What to change" placeholder="Ask for a change, such as: add a step that runs the tests" className="h-8 flex-1 text-xs" value={revise} disabled={busy} onChange={(e) => setRevise(e.target.value)} />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !revise.trim()}>Ask for changes</Button>
          </form>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t pt-2.5">
        <Button data-focus-key="save-draft" disabled={busy || !canSave} onClick={onSave}>{kind === "mix" ? "Save profile" : draft?.improvedFrom ? "Save as a local pack" : "Save to library"}</Button>
        <span className="text-xs text-muted-foreground">
          {checks.blocked ? "Save stays off while a blocker stands." : !choicesChecked ? "Check your choices before saving." : kind === "mix" ? "Saves a new profile, switched off." : "Saves to the library, switched off."}
        </span>
      </div>
    </Card>
  )
}

function SavedCard({ saved, text, addOnly }: { saved: { id?: string; name?: string; libraryOnly?: boolean } | null; text: string; addOnly: boolean }) {
  const { state, set, run, profiles, profilesError, actions } = usePanel()
  const [profile, setProfile] = React.useState(profiles[0]?.name ?? "")
  const [newProfile, setNewProfile] = React.useState(saved?.id ?? "")
  const added = saved?.id ? profiles.find((p) => p.name === profile)?.members.some((m) => isWholePackMember(m) && m.packId === saved.id) : false
  return (
    <Card size="sm" aria-label="Saved" className="gap-2 px-3.5 py-3 text-xs">
      <b>{text}</b>
      {saved?.libraryOnly ? <Note>This pack is available in the library only.</Note> : null}
      {saved?.id && !saved.libraryOnly && profiles.length ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void run(() => request("packdeck.profile.add", { name: profile, pack: saved.id }), `Adding ${saved.id} to ${profile}`) }}>
          <NativeSelect size="sm" aria-label="Profile to add to" value={profile} onChange={(e) => setProfile(e.target.value)}>
            {profiles.map((p) => <NativeSelectOption key={p.name} value={p.name}>{p.name}</NativeSelectOption>)}
          </NativeSelect>
          <Button type="submit" size="sm" disabled={state.busy || !profile || added}>{added ? `In ${profile}` : "Add to profile"}</Button>
        </form>
      ) : null}
      {saved?.id && !saved.libraryOnly && !profiles.length && !profilesError ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => {
          e.preventDefault()
          const name = newProfile.trim()
          if (!name) { set({ error: "Enter a profile name." }); return }
          void run(async () => {
            await request("packdeck.profile.create", { name })
            await request("packdeck.profile.add", { name, pack: saved.id })
            set({ view: "profiles", profileOpen: name, selected: name, target: name, create: false, ...(addOnly ? { addOpen: false, addThread: "" } : { thread: "" }), reader: null })
          }, `Creating profile ${name}`)
        }}>
          <Input aria-label="New profile name" placeholder="Profile name" className="h-8 max-w-48 text-xs" value={newProfile} disabled={state.busy} onChange={(e) => setNewProfile(e.target.value)} />
          <Button type="submit" variant="brand" size="sm" disabled={state.busy || !newProfile.trim()}>Create profile with this pack</Button>
        </form>
      ) : null}
      {saved?.id ? (
        <div><Button variant="outline" size="sm" onClick={() => actions.showPack(saved.id!, addOnly ? { addOpen: false, addThread: "" } : { thread: "" })}>Show in Library</Button></div>
      ) : null}
    </Card>
  )
}
