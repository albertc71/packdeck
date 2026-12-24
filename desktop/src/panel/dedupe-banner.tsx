// Duplicate-load and shadow warning banner with expandable details and one-click Deduplicate action.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ChevronDownIcon, ChevronRightIcon, GitCompareIcon, TriangleAlertIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

import { dedupeIssueCounts } from "./hub-shared"
import { agentName } from "../../../src/harness-registry"
import { count } from "./model"
import { usePanel } from "./panel-state"
import { skillFile } from "./unread-notices"

export function DedupeBanner() {
  const { state, dedupe: report, installed, labels, actions } = usePanel()
  const [expanded, setExpanded] = React.useState(false)
  const unopened = state.data?.unopenedFolders
  const { switchesError, profilesError, stateError, approvalsError } = state.data ?? {}
  // The notices above the banner name these files and folders already, and a closed folder's name covers what is in it.
  const dedupe = React.useMemo(() => {
    const named = [...installed.filter((skill) => skill.unreadable).map(skillFile), ...(unopened ?? []).map((folder) => folder.path)]
    const covers = (name: string, path: string) => path === name || path.startsWith(name + (name.includes("\\") ? "\\" : "/"))
    const said = new Set([switchesError, profilesError, stateError, approvalsError].filter(Boolean))
    return report && (named.length || said.size)
      ? { ...report, warnings: report.warnings.filter(({ path, message }) => !(path && named.some((name) => covers(name, path))) && !said.has(message)) }
      : report
  }, [report, installed, unopened, switchesError, profilesError, stateError, approvalsError])
  const counts = dedupeIssueCounts(dedupe)
  if (!dedupe || !counts.hasIssues) return null

  const hasActive = counts.activeDuplicates > 0 || counts.leakedFallbacks > 0
  const parts: string[] = []
  if (counts.activeDuplicates > 0) parts.push(`${count(counts.activeDuplicates, "duplicate-load warning")}`)
  if (counts.leakedFallbacks > 0) parts.push(`${count(counts.leakedFallbacks, `leaked ${agentName("grok")} fallback plugin`)}`)
  if (counts.shadowed > 0) parts.push(`${count(counts.shadowed, "shadowed item")}`)
  if (counts.warnings > 0) parts.push(`${count(counts.warnings, "dedupe warning")}`)

  const leaked = dedupe.grokFallbacks.filter((f) => f.leaked)

  return (
    <section
      data-testid="dedupe-banner"
      aria-label="Duplicate-load and shadow warnings"
      className={`mx-[18px] mt-2.5 flex shrink-0 flex-col gap-2 rounded-lg border px-3 py-2 text-xs ${
        hasActive
          ? "border-destructive/30 bg-destructive/10 text-destructive-foreground"
          : "border-warning-border bg-warning-soft text-warning-foreground"
      }`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <TriangleAlertIcon className="size-3.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <b className="font-semibold">{parts.join(" · ")}</b>
          <span className="ml-1.5 opacity-90">
            {hasActive
              ? "Active duplicates can load the same item twice in a harness."
              : "Higher-precedence roots shadow lower copies in at least one harness."}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={expanded}
            data-focus-key="dedupe-details-toggle"
            onClick={() => setExpanded((prev) => !prev)}
            className="h-6 px-2 text-xs text-current hover:bg-background/30"
          >
            {expanded ? <ChevronDownIcon data-icon="inline-start" /> : <ChevronRightIcon data-icon="inline-start" />}
            {expanded ? "Hide details" : "Details"}
          </Button>
          <Button
            type="button"
            variant={hasActive ? "destructive" : "outline"}
            size="xs"
            data-focus-key="dedupe-fix"
            disabled={state.busy}
            onClick={actions.runDeduplicate}
            className="h-6 px-2.5 text-xs"
          >
            <GitCompareIcon data-icon="inline-start" />
            Deduplicate
          </Button>
        </div>
      </div>

      {expanded ? (
        <div
          data-testid="dedupe-details"
          className="flex flex-col gap-1.5 border-t border-current/15 pt-2 text-[11.5px] text-foreground"
        >
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            <span>{agentName("grok")} dedupe mode:</span>
            <Badge variant="outline" className="font-mono text-[10.5px]">
              {dedupe.grokMode === "disable-compat" ? "disable-compat" : "smart-omission"}
            </Badge>
            <span>Manual copies on disk are shown here and never deleted silently.</span>
          </div>

          {dedupe.activeDuplicates.map((overlap, idx) => (
            <div key={`dup:${overlap.harness}:${overlap.kind}:${overlap.name}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
              <Badge variant="destructive" className="text-[10px]">Duplicate load</Badge>
              <Badge variant="secondary" className="gap-1 text-[10px]">
                <HarnessIcon harness={overlap.harness} className="size-3" />
                {labels[overlap.harness] ?? overlap.harness}
              </Badge>
              <Badge variant="outline" className="text-[10px]">{overlap.kind}</Badge>
              <b className="font-semibold">{overlap.name}</b>
              <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{overlap.detail}</span>
            </div>
          ))}

          {leaked.map((item) => (
            <div key={`leak:${item.slug}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
              <Badge variant="destructive" className="text-[10px]">{agentName("grok")} leak</Badge>
              <Badge variant="secondary" className="gap-1 text-[10px]">
                <HarnessIcon harness="grok" className="size-3" />
                {agentName("grok")}
              </Badge>
              <b className="font-mono font-semibold">{item.slug}</b>
              <span className="min-w-0 flex-1 text-muted-foreground">
                {`Claude plugin slug is reachable by ${agentName("grok")} without an explicit override in ~/.grok/config.toml. Click Deduplicate to sync its plugin list.`}
              </span>
            </div>
          ))}

          {dedupe.shadowed.map((overlap, idx) => (
            <div key={`shadow:${overlap.harness}:${overlap.kind}:${overlap.name}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
              <Badge variant="warning" className="text-[10px]">Shadowed</Badge>
              <Badge variant="secondary" className="gap-1 text-[10px]">
                <HarnessIcon harness={overlap.harness} className="size-3" />
                {labels[overlap.harness] ?? overlap.harness}
              </Badge>
              <Badge variant="outline" className="text-[10px]">{overlap.kind}</Badge>
              <b className="font-semibold">{overlap.name}</b>
              <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{overlap.detail}</span>
            </div>
          ))}

          {dedupe.warnings.map((warning, idx) => (
            <div key={`warn:${warning.code}:${idx}`} className="flex flex-wrap items-start gap-1.5 rounded-md border bg-background/80 px-2.5 py-1.5">
              <Badge variant="warning" className="text-[10px]">{warning.code}</Badge>
              {warning.harness ? (
                <Badge variant="secondary" className="gap-1 text-[10px]">
                  <HarnessIcon harness={warning.harness} className="size-3" />
                  {labels[warning.harness] ?? warning.harness}
                </Badge>
              ) : null}
              <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{warning.message}</span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  )
}
