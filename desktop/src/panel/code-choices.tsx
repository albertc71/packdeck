// What a code route or a link source parser chose, shown before anything is sent or fetched.
import * as React from "react"
import { Button } from "@/components/ui/button"
import { notesOf, requestWithNotes } from "./model"
import { joinNotices } from "./notice-rule"
import { usePanel } from "./panel-state"
import { routeLabel } from "./send-rule"

export type RouteChoice = { plugin: Plugin; agent: string; backend: string; model: string; request: string; destination: string }
export type SourceChoice = { plugin: Plugin; link: string; source: string; host: string; pin: string | null; kind: string; destination: string }
type Plugin = { id: string; version: string; sha256: string }

// The approved code plugins of one point that are switched on. Read again when the window is focused, since Plugins and
// the command line can change them.
export function useCodePlugins(point: "route" | "source", active: boolean): string[] {
  const { set } = usePanel()
  const [ids, setIds] = React.useState<string[]>([])
  React.useEffect(() => {
    if (!active) return
    let current = true
    // What this background read says is shown even when the view has changed since, as for a draft's.
    const said = (notes: string[]) => { if (notes.length) set((s) => ({ notice: joinNotices(s.notice, ...notes) })) }
    const read = () => requestWithNotes("packdeck.code.list").then(
      ({ value: list, notes }: { value: Array<{ id: string; point?: string; enabled: boolean }>; notes: string[] }) => {
        said(notes)
        if (current) setIds(list.filter((item) => item.point === point && item.enabled).map((item) => item.id))
      },
      (error) => {
        said(notesOf(error))
        if (current) setIds([])
      },
    )
    void read()
    window.addEventListener("focus", read)
    return () => { current = false; window.removeEventListener("focus", read) }
  }, [point, active, set])
  return ids
}

const named = (plugin: Plugin) => `${plugin.id} v${plugin.version} (sha256 ${plugin.sha256.slice(0, 12)}…)`

export function RouteChoicePanel({ choice, busy, onSend, onCancel }: { choice: RouteChoice; busy: boolean; onSend: () => void; onCancel: () => void }) {
  return (
    <section aria-label="Route choice" className="flex flex-col gap-2 rounded-md border bg-background p-3 text-xs [overflow-wrap:anywhere]">
      <b>{`Send to ${routeLabel(choice.backend)} with model ${choice.model}`}</b>
      <p>{`Chosen by ${named(choice.plugin)}. It was given only the kind of request and its own choices.`}</p>
      <p>{`Packdeck sends the request below, sha256 ${choice.request.slice(0, 12)}…, once, with no tools.`}</p>
      <div className="flex gap-1.5">
        <Button size="sm" data-focus-key="send-chosen" disabled={busy} onClick={onSend}>Send</Button>
        <Button size="sm" variant="outline" onClick={onCancel}>Cancel</Button>
      </div>
    </section>
  )
}

export function SourceChoicePanel({ choice, busy, onFetch }: { choice: SourceChoice; busy: boolean; onFetch: () => void }) {
  return (
    <section aria-label="Parser choice" className="flex flex-col gap-2 rounded-md border bg-card p-3 text-xs [overflow-wrap:anywhere]">
      <b>{`Fetch from ${choice.host}`}</b>
      <p>{`Named by ${named(choice.plugin)} for the link above. Nothing has been fetched.`}</p>
      <p><code className="font-mono">{choice.source}</code>{choice.pin ? <><br />{`Pinned to ${choice.pin}`}</> : null}</p>
      <div>
        <Button type="button" size="sm" data-focus-key="fetch-chosen" disabled={busy} onClick={onFetch}>Fetch and review</Button>
      </div>
    </section>
  )
}
