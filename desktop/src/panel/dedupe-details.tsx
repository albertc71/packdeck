// Every duplicate load, leak and hidden copy the engine reported, and the button that fixes those it can.
import { HarnessIcon } from "@/components/harness-icons"
import { GitCompareIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

import { agentName } from "../../../src/harness-registry"
import { SMALL } from "./home-parts"
import { usePanel } from "./panel-state"

export function DedupeDetails() {
  const { state, dedupe, labels, actions } = usePanel()
  if (!dedupe) return null
  const leaked = dedupe.grokFallbacks.filter((f) => f.leaked)
  const canFix =
    dedupe.activeDuplicates.some((item) => item.fixable) ||
    leaked.some((item) => item.fixable) ||
    dedupe.warnings.some((item) => item.fixable)
  return (
    <div data-testid="dedupe-details" className="flex flex-col gap-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>{agentName("grok")} dedupe mode:</span>
        <Badge variant="outline" className="font-mono text-xs">
          {dedupe.grokMode === "disable-compat" ? "disable-compat" : "smart-omission"}
        </Badge>
        <span>Manual copies on disk are shown here and never deleted silently.</span>
      </div>

      {dedupe.activeDuplicates.map((overlap, idx) => (
        <div key={`dup:${overlap.harness}:${overlap.kind}:${overlap.name}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
          <Badge variant="destructive" className="text-xs">Duplicate load</Badge>
          <Badge variant="secondary" className="gap-1 text-xs">
            <HarnessIcon harness={overlap.harness} className="size-3" />
            {labels[overlap.harness] ?? overlap.harness}
          </Badge>
          <Badge variant="outline" className="text-xs">{overlap.kind}</Badge>
          <b className="font-semibold [overflow-wrap:anywhere]">{overlap.name}</b>
          <span className="min-w-0 flex-auto text-muted-foreground [overflow-wrap:anywhere]">{overlap.detail}</span>
        </div>
      ))}

      {leaked.map((item) => (
        <div key={`leak:${item.slug}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
          <Badge variant="destructive" className="text-xs">{agentName("grok")} leak</Badge>
          <Badge variant="secondary" className="gap-1 text-xs">
            <HarnessIcon harness="grok" className="size-3" />
            {agentName("grok")}
          </Badge>
          <b className="font-mono font-semibold [overflow-wrap:anywhere]">{item.slug}</b>
          <span className="min-w-0 flex-auto text-muted-foreground [overflow-wrap:anywhere]">
            {`Claude plugin slug is reachable by ${agentName("grok")} without an explicit override in ~/.grok/config.toml. ${item.fixable ? "Click Deduplicate to sync its plugin list." : "Packdeck leaves this plugin setting in place."}`}
          </span>
        </div>
      ))}

      {dedupe.shadowed.map((overlap, idx) => (
        <div key={`shadow:${overlap.harness}:${overlap.kind}:${overlap.name}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
          <Badge variant="warning" className="text-xs">Shadowed</Badge>
          <Badge variant="secondary" className="gap-1 text-xs">
            <HarnessIcon harness={overlap.harness} className="size-3" />
            {labels[overlap.harness] ?? overlap.harness}
          </Badge>
          <Badge variant="outline" className="text-xs">{overlap.kind}</Badge>
          <b className="font-semibold [overflow-wrap:anywhere]">{overlap.name}</b>
          <span className="min-w-0 flex-auto text-muted-foreground [overflow-wrap:anywhere]">{overlap.detail}</span>
        </div>
      ))}

      {dedupe.warnings.map((warning, idx) => (
        <div key={`warn:${warning.code}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
          <Badge variant="warning" className="text-xs">{warning.code}</Badge>
          {warning.harness ? (
            <Badge variant="secondary" className="gap-1 text-xs">
              <HarnessIcon harness={warning.harness} className="size-3" />
              {labels[warning.harness] ?? warning.harness}
            </Badge>
          ) : null}
          <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{warning.message}</span>
        </div>
      ))}
      {canFix ? (
        <div>
          <Button variant="outline" className={SMALL} data-focus-key="dedupe-fix" disabled={state.busy} onClick={actions.runDeduplicate}>
            <GitCompareIcon data-icon="inline-start" />Deduplicate
          </Button>
        </div>
      ) : null}
    </div>
  )
}
