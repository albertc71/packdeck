// The Library Organizer: one request of names, short descriptions, tags and fingerprints (never skill files), shown
// whole before it is copied or sent. The offline audit of duplicates and drift is shown at once; the AI's reply adds
// tag suggestions, and nothing is tagged until the person applies the ones they keep ticked.
import * as React from "react"

import { ChevronDownIcon, CopyIcon, SendIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Textarea } from "@/components/ui/textarea"

import { count, request } from "./model"
import { organizerPicks, usePanel, type OrganizerReply } from "./panel-state"
import { Cap, Note } from "./parts"
import { menuState, SendProgress } from "./send-progress"
import { sendMenu, sendRoutes, type SendRoute } from "./send-rule"

type Group = { keys: string[]; why: string }

const bytes = (n: number) => (n < 1024 ? `${n} bytes` : `${(n / 1024).toFixed(1)} KB`)

export function Organizer() {
  const { state, set, run, actions } = usePanel()
  const [pasted, setPasted] = React.useState("")
  const shown = state.organizer?.shown ?? null
  const reply = state.organizer?.reply ?? null
  const picked = state.organizer?.picked ?? []
  const setPicked = (next: string[]) => set((s) => (s.organizer ? { organizer: { ...s.organizer, picked: next } } : {}))
  const sending = state.sending.organizer
  const message = shown ? { ask: {}, sendable: shown.sendable } : null
  const sendable = Boolean(shown && shown.skills > 0)
  React.useEffect(() => { if (sendable) void actions.loadRoutes() }, [sendable])
  const lastRoute = state.drafts.reduce<{ at: number; route: string } | null>((last, d) => (d.sentAt !== null && (last === null || d.sentAt > last.at) ? { at: d.sentAt, route: d.route } : last), null)?.route
  const offered = message ? sendRoutes(message, state.routes, lastRoute) : []
  const menu = message ? sendMenu(message, state.routes, lastRoute) : []

  const take = (value: OrganizerReply) => set((s) => (s.organizer ? { organizer: { ...s.organizer, reply: value, picked: organizerPicks(value) } } : {}))
  // A request, its reply and its ticked tags belong together: reading the library again starts a new review, and a
  // refusal because the library changed drops the old one so the person reads the new request first.
  const show = (page = 0) => void run(async () => { set({ organizer: { shown: await request("packdeck.organize.request", { page }), reply: null, picked: [] } }); setPasted("") })
  const stale = (error: unknown) => { if (/library changed/.test((error as Error)?.message ?? "")) set({ organizer: null }); throw error }
  const send = (route: SendRoute) => void actions.sendOrganizer(shown!.sha256, shown!.snapshot, shown!.page, route)
  const copy = async () => {
    try { await navigator.clipboard.writeText(shown!.prompt.text); set({ notice: "Copied the request. Paste the AI's whole reply below." }) }
    catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const check = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    take(await request("packdeck.organize.check", { reply: pasted, request: shown!.sha256, snapshot: shown!.snapshot, page: shown!.page }).catch(stale))
    setPasted("")
  })
  const apply = () => void run(async () => {
    const byKey = new Map<string, string[]>()
    for (const item of picked) { const [key, tag] = item.split("\n"); byKey.set(key, [...(byKey.get(key) ?? []), tag]) }
    const result = await request("packdeck.organize.apply", { picks: [...byKey].map(([key, add]) => ({ key, add })), request: shown!.sha256, snapshot: shown!.snapshot, page: shown!.page }).catch(stale)
    // The tags changed the library's request, so it is read again before another review.
    set({ organizer: null })
    return { effects: [`Added ${count(picked.length, "tag")} to ${count(byKey.size, "skill")}.`], applied: result.applied }
  })
  const groups = (title: string, items: Group[], from: string) => (
    <section aria-label={title} className="flex flex-col gap-1">
      <Cap>{title}</Cap>
      {items.length ? items.map((g, i) => (
        <div key={i} className="rounded-md border px-2.5 py-1.5 text-xs">
          <div>{g.why}</div>
          <ul className="m-0 mt-1 ml-4 list-disc font-mono text-[11px]">{g.keys.map((k) => <li key={k}>{k}</li>)}</ul>
          <span className="text-muted-foreground">{from}</span>
        </div>
      )) : <span className="text-xs text-muted-foreground">None found.</span>}
    </section>
  )
  return (
    <section aria-label="Library organizer" className="flex flex-col gap-3">
      <Note>Sends names, the start of each description, tags and, where a skill can be read in full within the limits, a short fingerprint of it. No skill files leave. Antigravity is not offered here.</Note>
      {!shown ? <div><Button data-focus-key="show-organizer" disabled={state.busy} onClick={() => show()}>Show request</Button></div> : (
        <Card size="sm" aria-label="Request" className="gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <Cap>Request</Cap>
            <Badge variant="secondary" className="font-mono text-[10.5px]">{`organize v${shown.prompt.version}`}</Badge>
            <span className="text-xs text-muted-foreground">{`${bytes(shown.bytes)} · ${count(shown.skills, "skill")}${shown.omitted ? ` · ${shown.omitted} left out` : ""}${shown.unaudited ? ` · ${shown.unaudited} not audited` : ""}`}</span>
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {!sendable ? <Button size="sm" data-focus-key="refresh-organizer" disabled={state.busy} onClick={() => show(shown.page)}>Read the library again</Button> : null}
              {sendable && state.routes === null && !state.routesError ? <span role="status" className="text-xs text-muted-foreground">Checking Send routes…</span> : null}
              {sendable && offered.length && !sending ? (
                <ButtonGroup aria-label="Send">
                  <Button size="sm" data-focus-key="send" onClick={() => send(offered[0])}><SendIcon data-icon="inline-start" />{`Send to ${offered[0].label}`}</Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button size="sm" aria-label="Other ways to send" className="px-1.5" />}><ChevronDownIcon /></DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-64">
                      {menu.map((r) => (
                        <DropdownMenuItem key={r.agent} disabled={r.status !== "ready"} onClick={() => send(r)} className="flex-col items-start gap-0">
                          <span>{`Send to ${r.label}`}</span>
                          <span className="text-xs text-muted-foreground">{menuState(r)}</span>
                        </DropdownMenuItem>
                      ))}
                      <DropdownMenuSeparator />
                      <DropdownMenuItem onClick={() => void copy()}><CopyIcon />Copy prompt instead</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </ButtonGroup>
              ) : null}
              {sendable ? <Button variant={offered.length ? "outline" : "default"} size="sm" data-focus-key="copy-prompt" disabled={Boolean(sending)} onClick={() => void copy()}><CopyIcon data-icon="inline-start" />Copy prompt</Button> : null}
            </div>
          </div>
          {shown.pages > 1 ? (
            <div role="group" aria-label="Batch" className="flex flex-wrap items-center gap-2 text-xs">
              <span>{`Batch ${shown.page + 1} of ${shown.pages}: ${count(shown.total, "skill")} in the library. The audit below covers all of them; this request tags one batch.`}</span>
              <Button size="sm" variant="outline" disabled={state.busy || Boolean(sending) || shown.page === 0} onClick={() => show(shown.page - 1)}>Previous batch</Button>
              <Button size="sm" variant="outline" disabled={state.busy || Boolean(sending) || shown.page >= shown.pages - 1} onClick={() => show(shown.page + 1)}>Next batch</Button>
            </div>
          ) : null}
          {sending ? <SendProgress sending={sending} onCancel={() => actions.cancelSend("organizer")} /> : null}
          <div className="font-mono text-[11px] break-all text-muted-foreground">{`sha256 ${shown.sha256}`}</div>
          {sendable ? (
            <>
              <pre aria-label="Request text" tabIndex={0} className="max-h-[260px] overflow-auto rounded-md bg-muted px-3 py-2.5 font-mono text-[11px] whitespace-pre-wrap">{shown.prompt.text}</pre>
              <label className="flex flex-col gap-1.5 text-xs font-medium">
                Paste the reply
                <Textarea rows={4} value={pasted} disabled={state.busy || Boolean(sending)} onChange={(e) => setPasted(e.target.value)} placeholder="The AI's whole reply, unchanged" className="font-mono text-[11px]" />
              </label>
              <div><Button size="sm" data-focus-key="check-reply" disabled={state.busy || Boolean(sending)} onClick={check}>Check reply</Button></div>
            </>
          ) : <span className="text-xs text-muted-foreground">No skill can be sent for tagging right now. The audit below still covers the whole library.</span>}
        </Card>
      )}
      {shown ? (
        <Card size="sm" aria-label="Audit" className="gap-3 px-3.5 py-3">
          {groups("Duplicates, from fingerprints on this computer", shown.audit.duplicates, "Same files")}
          {groups("Drift, from fingerprints on this computer", shown.audit.drift, "Same name, different files")}
          {reply ? (
            <>
              {groups("Duplicates, from the AI", reply.duplicates, "AI suggestion")}
              {groups("Drift, from the AI", reply.drift, "AI suggestion")}
              <section aria-label="Suggested tags" className="flex flex-col gap-1.5">
                <Cap>Suggested tags</Cap>
                {reply.tags.length ? reply.tags.map((t) => (
                  <div key={t.key} className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono text-[11px]">{t.key}</span>
                    {t.add.map((tag) => {
                      const id = `${t.key}\n${tag}`
                      return (
                        <label key={tag} className="flex items-center gap-1.5">
                          <Checkbox aria-label={`Add ${tag} to ${t.key}`} checked={picked.includes(id)} disabled={state.busy} onCheckedChange={(on) => setPicked(on ? [...picked, id] : picked.filter((p) => p !== id))} />{tag}
                        </label>
                      )
                    })}
                  </div>
                )) : <span className="text-xs text-muted-foreground">No tags suggested.</span>}
                <div className="flex items-center gap-2"><Button size="sm" data-focus-key="apply-tags" disabled={state.busy || !picked.length} onClick={apply}>{`Apply ${count(picked.length, "tag")}`}</Button><span className="text-xs text-muted-foreground">Only the ticked tags are added; nothing else changes.</span></div>
              </section>
            </>
          ) : null}
        </Card>
      ) : null}
    </section>
  )
}
