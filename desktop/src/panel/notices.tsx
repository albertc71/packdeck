// The notices above the screens: an error, profile clashes, which agents to reload, and anything else the engine said.
import * as React from "react"

import { InfoIcon, TriangleAlertIcon, XIcon } from "@/components/icons"
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"

import { shortStep, type Clash } from "./model"
import { usePanel } from "./panel-state"
import { IconButton } from "./parts"

// The notices sit in a polite live region, so each Alert gives up its own alert role; a notice keeps its element
// while its words stay the same, so a redraw does not announce it again.
const notice = "notice py-1.5 pl-2.5 text-[12.5px] has-data-[slot=alert-action]:pr-10 *:[svg]:translate-y-px"
const text = "text min-w-0 whitespace-pre-wrap text-[12.5px] [overflow-wrap:anywhere] text-current"

export function Notices() {
  const { state, set, clashes } = usePanel()
  const switchesError = state.data?.switchesError
  const dismiss = (label: string, patch: Parameters<typeof set>[0]) => (
    <AlertAction className="top-1.5 right-1.5">
      <IconButton label={label} size="icon-xs" variant="ghost" onClick={() => set(patch)}><XIcon /></IconButton>
    </AlertAction>
  )
  const groups = new Map<string, Clash[]>()
  for (const clash of clashes) {
    const kind = clash.kind ?? "skill"
    const key = `${kind}\n${clash.profiles.join("\n")}`
    groups.set(key, [...(groups.get(key) ?? []), clash])
  }
  return (
    <div id="messages" aria-live="polite" className="flex max-h-[35vh] shrink-0 flex-col gap-1.5 overflow-auto px-[18px] pb-2.5 empty:p-0">
      {state.busy && state.data && !state.unchecked && state.activity ? (
        <div
          key="activity"
          role="status"
          data-testid="activity-status"
          className="flex items-center gap-2 rounded-lg border border-brand-border bg-brand-soft px-2.5 py-1.5 text-[12.5px] font-medium text-brand-foreground"
        >
          <Spinner className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{state.activity}</span>
        </div>
      ) : null}
      {state.error ? (
        <Alert key="error" role={undefined} variant="destructive" className={`${notice} error border-destructive/30 bg-destructive/10`}>
          <TriangleAlertIcon />
          <AlertDescription className={text}>{state.error}</AlertDescription>
          {dismiss("Dismiss error", { error: "" })}
        </Alert>
      ) : null}
      {switchesError ? (
        <Alert key="switches" role={undefined} variant="destructive" data-testid="switches-error" className={`${notice} border-destructive/30 bg-destructive/10`}>
          <TriangleAlertIcon />
          <AlertDescription className={text}>
            <b>{`${switchesError}.`}</b>
            {" Until then Packdeck cannot tell which skills it switched off, and it will not switch a skill or a profile."}
          </AlertDescription>
        </Alert>
      ) : null}
      {[...groups].map(([key, group]) => {
        const names = group.map((c) => c.name).join(", "), where = group[0].profiles
        const kind = group[0].kind ?? "skill"
        const kindLabel = kind === "hook" ? "Hook" : kind === "agent" ? "Subagent" : kind === "mcp" ? "MCP server" : kind === "command" ? "Command" : "Skill"
        return (
          <Alert key={`clash:${key}`} role={undefined} variant="warning" className={`${notice} warn has-data-[slot=alert-action]:pr-22`}>
            <TriangleAlertIcon />
            <AlertDescription className={text}>
              <b>{`${kindLabel} ${group.length === 1 ? "clash" : "clashes"}: ${names}`}</b>
              {` ${group.length === 1 ? "is" : "are"} on in ${where.slice(0, -1).join(", ")}${where.length > 1 ? " and " : ""}${where[where.length - 1]}. Agents load only one of them.`}
            </AlertDescription>
            <AlertAction className="top-1.5 right-1.5">
              <Button size="xs" variant="outline" aria-label={`Inspect ${where[0]}`} onClick={() => set({ reader: null, view: "profiles", selected: where[0], target: where[0] })}>Inspect</Button>
            </AlertAction>
          </Alert>
        )
      })}
      {state.reload.length ? (
        <Alert key="reload" role={undefined} variant="info" className={`${notice} info`}>
          <InfoIcon />
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="lead whitespace-nowrap">Reload to pick up the change:</span>
            {state.reload.map((r) => (
              <Badge key={r.agent} variant="outline" title={r.step} className="chip bg-card font-normal">{r.agent}{" "}<small className="text-[11px] text-muted-foreground">{shortStep(r.step)}</small></Badge>
            ))}
          </div>
          {dismiss("Dismiss reload notice", { reload: [] })}
        </Alert>
      ) : null}
      {state.notice ? (
        <Alert key="notice" role={undefined} className={notice}>
          <InfoIcon />
          <AlertDescription className={text}>{state.notice}</AlertDescription>
          {dismiss("Dismiss notice", { notice: "" })}
        </Alert>
      ) : null}
    </div>
  )
}
