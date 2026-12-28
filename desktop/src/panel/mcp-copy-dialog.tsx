// "Copy to another agent" dialog for installed tool servers.
// Reuses src/mcp-translate.ts via packdeck.mcp.copy.preview / apply so the user reads the exact destination,
// exact bytes, referenced env-var names, omitted secrets, and unsupported fields before confirming.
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

function destinationLabel(write: NonNullable<McpCopyPreview["write"]>, serverName: string): string {
  if (write.createsFile) return "Creates new file"
  if (write.container) return `Adds to ${write.container}`
  return `Appends [mcp_servers.${serverName}]`
}

export function McpCopyDialog({ target }: { target: { id: string; name: string } }) {
  const { labels, set, run, actions } = usePanel()
  const [preview, setPreview] = React.useState<McpCopyPreview | null>(null)
  const [selected, setSelected] = React.useState<string>("")
  const [loading, setLoading] = React.useState(true)
  const [applying, setApplying] = React.useState(false)
  const [error, setError] = React.useState("")
  const [staleError, setStaleError] = React.useState(false)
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
    setStaleError(false)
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
    if (!preview || !preview.canCopy || !preview.write || !preview.previewHash || !preview.targetHarness || loading || applying) return
    setApplying(true)
    setError("")
    setStaleError(false)
    try {
      const result = await request("packdeck.mcp.copy.apply", {
        id: target.id,
        targetHarness: preview.targetHarness,
        previewHash: preview.previewHash,
      }) as McpCopyApplyResult
      if (!mountedRef.current) return
      set({ copyMcpTarget: null })
      void run(async () => ({
        effects: result.reload ? [`${result.label}: ${result.reload}`] : [],
      }), `Copied ${result.name}`, {
        text: `Copied ${result.name} to ${result.label}. Restore undoes this byte for byte.`,
      })
    } catch (err) {
      if (!mountedRef.current) return
      const msg = (err as Error)?.message || String(err)
      setError(msg)
      setStaleError(/changed since you previewed|preview it again|changed while Packdeck prepared/i.test(msg))
      setApplying(false)
    }
  }

  const sourceAgents = preview?.source.harnesses.map((h) => labels[h] ?? h).join(", ") ?? ""
  const activeTarget = preview?.targets.find((t) => t.harness === selected) ?? null
  const canConfirm = Boolean(preview && preview.canCopy && preview.write && preview.previewHash && !loading && !applying && !preview.refusal && selected === preview.targetHarness)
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
              ? `From ${sourceAgents}. Review the exact text and destination before confirming.`
              : "Review the exact text and destination before confirming."}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-4">
          {!preview && loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner />Preparing preview…
            </div>
          ) : !preview ? (
            <Alert variant="destructive" data-testid="mcp-copy-error">
              <AlertDescription className="[overflow-wrap:anywhere]">{error || "Could not prepare a copy preview for this tool server."}</AlertDescription>
            </Alert>
          ) : (
            <>
              {!preview.refusal ? (
                <section className="flex flex-col gap-2">
                  <h3 className="text-xs font-medium text-foreground">Destination agent</h3>
                  <div
                    role="radiogroup"
                    aria-label="Destination agent"
                    className="grid grid-cols-3 gap-1.5 max-[560px]:grid-cols-2"
                  >
                    {preview.targets.map((item) => {
                      const isSelected = item.harness === selected
                      const stateText = item.writable ? (item.createsFile ? "New file" : "Ready") : item.detected ? "Unavailable" : "Not found"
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
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          <span
                            title={item.reason ?? stateText}
                            className={`size-2 shrink-0 rounded-full ${
                              item.writable ? "bg-success" : item.detected ? "bg-warning" : "border border-muted-foreground/50 bg-transparent"
                            }`}
                          />
                        </button>
                      )
                    })}
                  </div>
                </section>
              ) : null}

              {error ? (
                <Alert variant="destructive" data-testid="mcp-copy-error">
                  <AlertDescription className="grid gap-2 [overflow-wrap:anywhere]">
                    <span>{error}</span>
                    {staleError ? (
                      <div>
                        <Button type="button" variant="outline" size="xs" data-testid="mcp-copy-refresh" onClick={() => loadPreview(selected || undefined)}>
                          <RefreshCwIcon data-icon="inline-start" />Refresh preview
                        </Button>
                      </div>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              {loading ? (
                <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                  <Spinner />Updating preview…
                </div>
              ) : preview.refusal ? (
                <Alert variant="destructive" data-testid="mcp-copy-refusal">
                  <AlertDescription className="[overflow-wrap:anywhere]">{preview.refusal}</AlertDescription>
                </Alert>
              ) : preview.write ? (
                <section className="flex flex-col gap-2 border-t pt-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-medium text-foreground">Destination file</h3>
                    <Badge variant="secondary" className="text-xs font-normal">{destinationLabel(preview.write, preview.source.name)}</Badge>
                  </div>
                  <code data-testid="mcp-copy-file" className="font-mono text-xs break-all text-foreground">{preview.write.file}</code>
                  <div className="mt-1 flex flex-col gap-1.5">
                    <h3 className="text-xs font-medium text-foreground">Exact text to add</h3>
                    <pre
                      data-testid="mcp-copy-added"
                      className="max-h-52 overflow-auto rounded-lg bg-secondary px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all text-foreground"
                    >{preview.write.added}</pre>
                    <p className="text-xs text-muted-foreground">Packdeck records these exact bytes so Restore can undo this copy byte for byte.</p>
                  </div>
                </section>
              ) : activeTarget ? (
                <Alert data-testid="mcp-copy-skipped" className="border-warning-border bg-warning-soft text-warning-foreground">
                  <TriangleAlertIcon className="size-4 shrink-0" />
                  <AlertDescription className="[overflow-wrap:anywhere]">
                    {`${activeTarget.label} cannot receive this copy: ${activeTarget.reason ?? "destination unavailable"}.`}
                  </AlertDescription>
                </Alert>
              ) : null}

              {preview.referencedEnvVars.length > 0 ? (
                <section data-testid="mcp-copy-env-refs" className="flex flex-col gap-1.5 border-t pt-3.5">
                  <h3 className="text-xs font-medium text-foreground">Environment variables referenced by name</h3>
                  <p className="text-xs text-muted-foreground">Values are never read, shown, or copied.</p>
                  <div className="flex flex-wrap gap-1.5">
                    {preview.referencedEnvVars.map((name) => (
                      <code key={name} className="rounded bg-secondary px-2 py-0.5 font-mono text-xs text-foreground">{name}</code>
                    ))}
                  </div>
                </section>
              ) : null}

              {preview.omittedSecrets.length > 0 ? (
                <section data-testid="mcp-copy-omitted-secrets" className="flex flex-col gap-1.5 border-t pt-3.5">
                  <h3 className="text-xs font-medium text-warning-foreground">Omitted secrets (never shown or copied)</h3>
                  <ul className="grid gap-1.5 text-xs">
                    {preview.omittedSecrets.map((item) => (
                      <li key={item.field} className="grid gap-0.5 [overflow-wrap:anywhere]">
                        <code className="font-mono text-foreground">{item.field}</code>
                        <span className="text-muted-foreground">{item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null}

              {preview.unsupportedFields.length > 0 ? (
                <section data-testid="mcp-copy-unsupported" className="flex flex-col gap-1.5 border-t pt-3.5">
                  <h3 className="text-xs font-medium text-foreground">Fields not carried over</h3>
                  <ul className="grid gap-1.5 text-xs">
                    {preview.unsupportedFields.map((item) => (
                      <li key={item.field} className="grid gap-0.5 [overflow-wrap:anywhere]">
                        <code className="font-mono text-foreground">{item.field}</code>
                        <span className="text-muted-foreground">{item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </section>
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
