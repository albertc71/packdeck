// "Copy to another agent" dialog for installed tool servers.
// Reuses src/mcp-translate.ts via packdeck.mcp.copy.preview / apply so the user reads what is left out,
// what is copied as written, the destination file, and the exact text before confirming.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CopyIcon, RefreshCwIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"

import type { McpCopyApplyResult, McpCopyPreview } from "../../../src/mcp-copy"
import { request } from "./model"
import { usePanel } from "./panel-state"

function ItemList({ testId, title, note, items, warn = false }: {
  testId: string; title: string; note?: string; items: McpCopyPreview["valuesLeftOut"]; warn?: boolean
}) {
  if (items.length === 0) return null
  return (
    <section data-testid={testId} className="flex flex-col gap-1.5 border-t pt-3.5">
      <h3 className={`text-xs font-medium ${warn ? "text-warning-foreground" : "text-foreground"}`}>{title}</h3>
      {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      <ul className="grid gap-1.5 text-xs">
        {items.map((item) => (
          <li key={item.field} className="grid gap-0.5 [overflow-wrap:anywhere]">
            <code className="font-mono text-foreground">{item.field}</code>
            <span className="text-muted-foreground">{item.reason}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}

export function McpCopyDialog({ target }: { target: { id: string; name: string } }) {
  const { labels, set, run, actions } = usePanel()
  const [preview, setPreview] = React.useState<McpCopyPreview | null>(null)
  const [selected, setSelected] = React.useState<string>("")
  const [loading, setLoading] = React.useState(true)
  const [applying, setApplying] = React.useState(false)
  const [error, setError] = React.useState("")
  const seqRef = React.useRef(0)
  const mountedRef = React.useRef(true)

  React.useEffect(() => () => {
    mountedRef.current = false
    seqRef.current++
  }, [])

  const loadPreview = React.useCallback((targetHarness?: string) => {
    const seq = ++seqRef.current
    setLoading(true)
    setError("")
    if (targetHarness !== undefined) setSelected(targetHarness)
    void request("packdeck.mcp.copy.preview", {
      id: target.id,
      ...(targetHarness ? { targetHarness } : {}),
    }).then(
      (result: McpCopyPreview) => {
        if (!mountedRef.current || seq !== seqRef.current) return
        setPreview(result)
        setSelected(result.targetHarness ?? "")
        setLoading(false)
      },
      (err: unknown) => {
        if (!mountedRef.current || seq !== seqRef.current) return
        setError((err as Error)?.message || String(err))
        setLoading(false)
      },
    )
  }, [target.id])

  React.useEffect(() => {
    loadPreview()
  }, [loadPreview])

  const confirm = async () => {
    if (!preview || !preview.canCopy || !preview.write || !preview.previewHash || !preview.targetHarness || loading || applying || error || selected !== preview.targetHarness) return
    setApplying(true)
    setError("")
    try {
      const result = await request("packdeck.mcp.copy.apply", {
        id: target.id,
        targetHarness: preview.targetHarness,
        previewHash: preview.previewHash,
      }) as McpCopyApplyResult
      if (!mountedRef.current) return
      set({ copyMcpTarget: null })
      void run(async () => ({
        effects: result.reload ? [result.reload] : [],
      }), `Copying ${result.name}`, {
        text: `Copied ${result.name} to ${result.label}. Restore in Settings takes it back together with everything else Packdeck changed.`,
      })
    } catch (err) {
      if (!mountedRef.current) return
      setError((err as Error)?.message || String(err))
      setApplying(false)
    }
  }

  const sourceAgents = preview?.source.harnesses.map((h) => labels[h] ?? h).join(", ") ?? ""
  const installedTargets = preview ? preview.targets.filter((item) => item.detected) : []
  const activeTarget = installedTargets.find((t) => t.harness === selected) ?? null
  const matchesSelected = Boolean(preview && !loading && !error && preview.targetHarness === selected)
  const canConfirm = Boolean(matchesSelected && preview?.canCopy && preview.write && preview.previewHash && !applying && !preview.refusal)
  const submitLabel = applying
    ? "Copying…"
    : preview?.refusal
      ? "Copy"
      : activeTarget
        ? `Copy to ${activeTarget.label}`
        : "Copy"

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !applying) actions.closeCopyMcp() }}>
      <DialogContent
        aria-label={`Copy ${target.name} to another agent`}
        data-testid="mcp-copy-dialog"
        className="flex max-h-[90vh] w-full max-w-[640px] flex-col gap-0 overflow-hidden p-0 sm:max-w-[640px]"
      >
        <DialogHeader className="border-b bg-surface px-5 py-3.5 pr-11">
          <DialogTitle className="text-base font-semibold [overflow-wrap:anywhere]">{`Copy ${target.name} to another agent`}</DialogTitle>
          <DialogDescription className="text-xs">
            {sourceAgents
              ? `From ${sourceAgents}. Review what changes before confirming.`
              : "Review what changes before confirming."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          {!preview && loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner />Preparing preview…
            </div>
          ) : !preview ? (
            <Alert variant="destructive" data-testid="mcp-copy-error">
              <AlertDescription className="grid gap-2 [overflow-wrap:anywhere]">
                <span>{error || "Could not prepare a copy preview for this tool server."}</span>
                <div>
                  <Button type="button" variant="outline" size="xs" data-testid="mcp-copy-refresh" onClick={() => loadPreview(selected || undefined)}>
                    <RefreshCwIcon data-icon="inline-start" />Refresh preview
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : (
            <>
              {!preview.refusal ? (
                <section className="flex flex-col gap-2">
                  <h3 className="text-xs font-medium text-foreground">Destination agent</h3>
                  {installedTargets.length > 0 ? (
                    <div
                      role="radiogroup"
                      aria-label="Destination agent"
                      className="grid grid-cols-3 gap-1.5 max-[560px]:grid-cols-2"
                    >
                      {installedTargets.map((item) => {
                        const isSelected = item.harness === selected
                        const stateText = item.writable ? (item.createsFile ? "New file" : "Ready") : "Unavailable"
                        return (
                          <button
                            key={item.harness}
                            type="button"
                            role="radio"
                            aria-checked={isSelected}
                            data-testid={`mcp-copy-target:${item.harness}`}
                            data-writable={item.writable ? "true" : "false"}
                            disabled={applying}
                            onClick={() => loadPreview(item.harness)}
                            className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors outline-none focus-visible:outline-2 focus-visible:outline-brand ${
                              isSelected
                                ? "border-brand bg-brand-soft font-semibold text-brand-foreground"
                                : item.writable
                                  ? "border-border bg-card text-foreground hover:bg-accent/50"
                                  : "border-dashed border-border bg-muted/40 text-muted-foreground hover:bg-muted/70"
                            }`}
                          >
                            <HarnessIcon harness={item.harness} className="size-4 shrink-0" />
                            <span className="grid min-w-0 flex-1">
                              <span className="truncate">{item.label}</span>
                              <span className={`text-[11px] font-normal ${item.writable ? "text-success-foreground" : "text-warning-foreground"}`}>{stateText}</span>
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <p data-testid="mcp-copy-no-targets" className="text-xs text-muted-foreground">No other supported agent was found on this computer.</p>
                  )}
                </section>
              ) : null}

              {error ? (
                <Alert variant="destructive" data-testid="mcp-copy-error">
                  <AlertDescription className="grid gap-2 [overflow-wrap:anywhere]">
                    <span>{error}</span>
                    <div>
                      <Button type="button" variant="outline" size="xs" data-testid="mcp-copy-refresh" onClick={() => loadPreview(selected || undefined)}>
                        <RefreshCwIcon data-icon="inline-start" />Refresh preview
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              ) : null}

              {loading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                  <Spinner />Updating preview…
                </div>
              ) : error ? null : preview.refusal ? (
                <>
                  <Alert variant="destructive" data-testid="mcp-copy-refusal">
                    <AlertDescription className="[overflow-wrap:anywhere]">{preview.refusal}</AlertDescription>
                  </Alert>
                  <ItemList testId="mcp-copy-values-left-out" title="Values left out" note="Not read, shown, or copied." items={preview.valuesLeftOut} warn />
                  <ItemList testId="mcp-copy-unsupported" title="Settings not copied" items={preview.settingsNotCopied} />
                </>
              ) : matchesSelected ? (
                <>
                  {!preview.write && activeTarget ? (
                    <Alert data-testid="mcp-copy-skipped" className="border-warning-border bg-warning-soft text-warning-foreground">
                      <TriangleAlertIcon className="size-4 shrink-0" />
                      <AlertDescription className="[overflow-wrap:anywhere]">
                        {`${activeTarget.label} cannot receive this copy: ${activeTarget.reason ?? "destination unavailable"}.`}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  <ItemList testId="mcp-copy-as-written" title="Looks like a key (copied as written)" note="Check before confirming. These parts go into the other agent's file unchanged." items={preview.copiedAsWritten} warn />
                  <ItemList
                    testId="mcp-copy-values-left-out"
                    title="Values left out"
                    note={activeTarget ? `Not read, shown, or copied. Set them in ${activeTarget.label} if needed.` : "Not read, shown, or copied."}
                    items={preview.valuesLeftOut}
                    warn
                  />
                  <ItemList testId="mcp-copy-unsupported" title="Settings not copied" items={preview.settingsNotCopied} />

                  {preview.referencedEnvVars.length > 0 ? (
                    <section data-testid="mcp-copy-env-refs" className="flex flex-col gap-1.5 border-t pt-3.5">
                      <h3 className="text-xs font-medium text-foreground">Variables kept by name</h3>
                      <p className="text-xs text-muted-foreground">Values are never read or shown.</p>
                      <div className="flex flex-wrap gap-1.5">
                        {preview.referencedEnvVars.map((name) => (
                          <code key={name} className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-foreground">{name}</code>
                        ))}
                      </div>
                    </section>
                  ) : null}

                  {preview.write ? (
                    <section className="flex flex-col gap-2 border-t pt-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-medium text-foreground">Destination file</h3>
                        <Badge variant="secondary" className="text-xs font-normal">
                          {preview.write.createsFile ? "New file" : "Adds to existing file"}
                        </Badge>
                      </div>
                      <code data-testid="mcp-copy-file" className="font-mono text-xs break-all text-foreground">{preview.write.file}</code>
                      <div className="mt-1 flex flex-col gap-1.5">
                        <h3 className="text-xs font-medium text-foreground">Exact text to add</h3>
                        <pre
                          data-testid="mcp-copy-added"
                          className="max-h-52 overflow-auto rounded-lg bg-secondary px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground"
                        >{preview.write.added}</pre>
                        <p className="text-xs text-muted-foreground">Recorded so Restore in Settings takes this copy back with everything else Packdeck changed (exact bytes if nothing else in the file changed).</p>
                      </div>
                    </section>
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 items-center justify-between gap-2 rounded-none border-t bg-surface px-5 py-3 sm:justify-between">
          <Button type="button" variant="ghost" size="sm" disabled={applying} onClick={actions.closeCopyMcp}>Cancel</Button>
          <Button
            type="button"
            variant="brand"
            size="sm"
            data-testid="mcp-copy-confirm"
            disabled={!canConfirm}
            onClick={() => void confirm()}
          >
            {applying ? <Spinner /> : <CopyIcon data-icon="inline-start" />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
