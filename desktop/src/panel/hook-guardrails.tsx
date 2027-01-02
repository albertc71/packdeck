import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import type { HookExpectation, HookGuardrail, HookGuardrailInput, HookGuardrailResult, HookGuardrailReview } from "../../../src/hook-runner"
import { formatTimeoutLabel } from "./hub-shared"
import { request } from "./model"
import { Cap } from "./parts"

// unread is why disabled-hooks.json cannot be read, for a hook that moves there when it is off: the ID this hook has until then
// may be that of an identical hook that is off. Key the component by it, so that nothing it read before a change stays.
export function HookGuardrails({ hookId, hookVersion, unread, input, canSave: canSaveInput, unsupported, testRunning }: {
  hookId: string; hookVersion: string; unread: string | undefined; input: Omit<HookGuardrailInput, "name" | "expect">; canSave: boolean; unsupported: boolean; testRunning: boolean
}) {
  const [loaded, setFixtures] = React.useState<HookGuardrail[] | null>(null)
  // Packdeck gives cases once the file reads again, before the window has heard whose ID this is now.
  const fixtures = unread && loaded?.length ? null : loaded
  const canSave = canSaveInput && !unread
  const [name, setName] = React.useState("")
  const [expect, setExpect] = React.useState<HookExpectation>("deny")
  const [review, setReview] = React.useState<{ baseVersion: string; previewVersion: string; value: HookGuardrailReview } | null>(null)
  const [results, setResults] = React.useState<HookGuardrailResult[] | null>(null)
  const [error, setError] = React.useState("")
  // Kept apart from error: a later load clears it, and must not clear the refusal of something the person pressed.
  const [loadError, setLoadError] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const [running, setRunning] = React.useState(false)
  const active = React.useRef<string | null>(null)
  const mounted = React.useRef(false)
  // Keep a preview made against newer disk bytes visible while the snapshot catches up,
  // then normalize so a later edit or revert clears it cleanly.
  const current = review && (review.previewVersion === hookVersion || review.baseVersion === hookVersion) ? review.value : null

  React.useEffect(() => {
    if (review && review.baseVersion !== review.previewVersion && review.previewVersion === hookVersion) {
      setReview({ ...review, baseVersion: hookVersion })
    }
  }, [hookVersion, review])

  // Track mount lifetime separately from hookId so a live-watch hook.id rotation after a script edit
  // never flips mounted=false or cancels an in-flight guardrail verification.
  React.useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (active.current) void request("packdeck.hook.cancel", { runId: active.current }).catch(() => undefined)
    }
  }, [])

  React.useEffect(() => {
    let stale = false
    void request("packdeck.hook.guardrails", { id: hookId }).then(
      (cases: HookGuardrail[]) => {
        if (!mounted.current || stale) return
        setFixtures(cases)
        setLoadError("")
      },
      (err: Error) => {
        if (!mounted.current || stale) return
        setFixtures(null)
        setLoadError(err.message)
      },
    )
    return () => { stale = true }
  }, [hookId])

  const work = async (action: () => Promise<void>) => {
    setBusy(true)
    setError("")
    try { await action() }
    catch (err) { if (mounted.current) setError(err instanceof Error ? err.message : String(err)) }
    finally { if (mounted.current) setBusy(false) }
  }
  const reload = async () => {
    const cases: HookGuardrail[] = await request("packdeck.hook.guardrails", { id: hookId })
    if (!mounted.current) return
    setFixtures(cases)
    setLoadError("")
  }
  const revise = (action: () => Promise<unknown>) => work(async () => {
    setReview(null)
    setResults(null)
    await action()
    await reload()
  })
  const preview = () => work(async () => {
    setReview(null)
    setResults(null)
    await reload()
    const value: HookGuardrailReview = await request("packdeck.hook.guardrail.preview", { id: hookId })
    const previewHook = value.cases[0]?.preview.hook
    const previewVersion = previewHook ? `${previewHook.sha256}:${previewHook.approvalHash ?? ""}` : hookVersion
    if (mounted.current) setReview({ baseVersion: hookVersion, previewVersion, value })
  })
  const verify = () => work(async () => {
    if (!current) return
    setReview(null)
    setResults(null)
    const runId = `guardrails:${crypto.randomUUID()}`
    active.current = runId
    setRunning(true)
    try {
      const answer: HookGuardrailResult[] = await request("packdeck.hook.guardrail.verify", { id: hookId, previewHash: current.previewHash, runId })
      if (mounted.current) setResults(answer)
    } finally {
      active.current = null
      if (mounted.current) setRunning(false)
    }
  })
  const disabled = busy || testRunning

  return (
    <section aria-label="Saved guardrails" className="flex flex-col gap-2 rounded-lg bg-background p-3 text-xs [overflow-wrap:anywhere]">
      <Cap>Saved guardrails</Cap>
      <p className="text-muted-foreground">Save the current JSON input with an expected decision. Use example input only. Verification runs local scripts in scratch folders and never changes approvals.</p>
      {unsupported ? <p>This hook needs a local script file Packdeck can hash before you can save or verify cases.</p> : null}
      <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => {
        event.preventDefault()
        if (disabled || !canSave || !name.trim()) return
        void revise(async () => {
          await request("packdeck.hook.guardrail.save", { id: hookId, input: { ...input, name, expect } })
          if (mounted.current) setName("")
        })
      }}>
        <Input aria-label="Guardrail name" size={24} className="h-7 min-w-36 flex-1 text-xs" maxLength={80} placeholder="Guardrail name" value={name} disabled={disabled} onChange={(event) => setName(event.target.value)} />
        <NativeSelect aria-label="Expected decision" size="sm" value={expect} disabled={disabled} onChange={(event) => setExpect(event.target.value === "allow" ? "allow" : "deny")}>
          <NativeSelectOption value="allow">Expect allow</NativeSelectOption>
          <NativeSelectOption value="deny">Expect deny</NativeSelectOption>
        </NativeSelect>
        <Button type="submit" variant="outline" size="sm" disabled={disabled || !canSave || !name.trim()}>Save case</Button>
      </form>
      {fixtures?.length ? (
        <ul className="flex flex-col gap-1">
          {fixtures.map((fixture) => (
            <li key={fixture.id} className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1">{fixture.name} · Expect {fixture.expect}</span>
              <Button size="xs" variant="ghost" disabled={disabled} aria-label={`Remove ${fixture.name}`} onClick={() => void revise(() => request("packdeck.hook.guardrail.remove", { id: hookId, caseId: fixture.id }))}>Remove</Button>
            </li>
          ))}
        </ul>
      ) : fixtures ? <p className="text-muted-foreground">No guardrails saved for this hook.</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" disabled={disabled || unsupported || !fixtures?.length} onClick={() => void preview()}>Preview saved cases</Button>
        {running ? <Button size="sm" variant="outline" onClick={() => { if (active.current) void request("packdeck.hook.cancel", { runId: active.current }).catch((err: Error) => { if (mounted.current) setError(err.message) }) }}>Stop verification</Button> : null}
      </div>
      {error || loadError || unread ? <p role="alert" className="text-destructive-foreground">{error || loadError || unread}</p> : null}
      {current ? (
        <section aria-label="Guardrail preview" className="flex flex-col gap-2 rounded-lg bg-muted p-2.5">
          <p>Review what will run. Each case uses a fresh scratch folder. A scratch folder does not prevent a script from reaching other files or the network.</p>
          <p><strong>Command:</strong> <code className="font-mono">{current.cases[0]?.preview.resolvedCommand}</code></p>
          <p><strong>Script SHA-256:</strong> <code className="font-mono break-all">{current.cases[0]?.preview.scriptSha256}</code></p>
          <p><strong>Preview SHA-256:</strong> <code className="font-mono break-all">{current.previewHash}</code></p>
          {current.cases.map(({ fixture, preview }) => (
            <div key={fixture.id}>
              <details>
                <summary className="cursor-pointer">{fixture.name} · {preview.dialect} · {preview.event} · {formatTimeoutLabel(preview.timeoutMs)}</summary>
                <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap font-mono">{preview.stdinJson}</pre>
              </details>
              {preview.warnings.length ? (
                <ul className="mt-1 list-disc space-y-1 pl-4 text-warning-foreground">
                  {[...new Set(preview.warnings)].map((warning) => <li key={warning}>{warning}</li>)}
                </ul>
              ) : null}
            </div>
          ))}
          <Button size="sm" className="self-start" disabled={disabled} onClick={() => void verify()}>Verify saved cases</Button>
        </section>
      ) : null}
      {results ? (
        <ul aria-label="Guardrail results" aria-live="polite" className="flex flex-col gap-2">
          {results.map((result) => (
            <li key={result.id} className="flex items-baseline gap-2">
              <Badge variant={result.passed ? "success" : "destructive"}>{result.passed ? "Pass" : "Fail"}</Badge>
              <div className="min-w-0">
                <p>{result.name} · Expected {result.expect}, observed {result.actual}</p>
                {result.blockNote ? <p className="font-semibold">{result.blockNote}</p> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  )
}
