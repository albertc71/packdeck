import * as React from "react"

import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import type { CurrentStateOmittedItem, CurrentStateProfilePreview } from "../../../src/engine"
import { count, request } from "./model"
import { usePanel } from "./panel-state"
import { Cap } from "./parts"

const KIND_LABELS: Record<string, string> = {
  skill: "Skill",
  hook: "Hook",
  agent: "Subagent",
  mcp: "MCP",
  command: "Command",
  override: "Override",
}

const OMISSION_LABELS: Record<CurrentStateOmittedItem["reason"], string> = {
  "installed-mcp": "Local MCP",
  "installed-hook": "Local hook",
  "policy-hook": "Policy hook",
  "per-agent-switch": "Per-agent override",
  "duplicate-skill-name": "Duplicate name",
  "unsupported-subagent": "Local subagent",
  "unsupported-command": "Local command",
  "unapproved-part": "Not approved",
  "unreadable-skill": "Unreadable",
  "gone-skill": "Missing",
  "lost-pack": "Missing",
  "unopened-folder": "Could not open",
  "emptied-folder": "Empty folder",
  "missing-folder": "Missing",
}

export function defaultCaptureName(existing: string[]): string {
  const taken = new Set(existing.map((name) => name.toLowerCase()))
  if (!taken.has("current setup")) return "Current setup"
  for (let i = 2; i < 100; i++) {
    const candidate = `Current setup ${i}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return "Saved setup"
}

export function SaveCurrentProfileDialog({ onClose }: { onClose: () => void }) {
  const { state, set, run, profiles } = usePanel()
  const [name, setName] = React.useState(() => defaultCaptureName(profiles.map((p) => p.name)))
  const [preview, setPreview] = React.useState<CurrentStateProfilePreview | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState("")
  const seqRef = React.useRef(0)

  const loadPreview = React.useCallback(() => {
    const seq = ++seqRef.current
    setLoading(true)
    setError("")
    request("packdeck.profile.capture.preview")
      .then(
        (answer: CurrentStateProfilePreview) => {
          if (seqRef.current !== seq) return
          setPreview(answer)
          setLoading(false)
        },
        (err: unknown) => {
          if (seqRef.current !== seq) return
          setPreview(null)
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        },
      )
  }, [])

  React.useEffect(() => {
    loadPreview()
  }, [loadPreview])

  const save = (event: React.FormEvent) => {
    event.preventDefault()
    if (!preview || !preview.members.length || !name.trim()) return
    const trimmed = name.trim()
    setError("")
    void run(async () => {
      try {
        const result = await request("packdeck.profile.capture.save", { name: trimmed, digest: preview.digest })
        set({ view: "profiles", profileOpen: trimmed, selected: trimmed, target: trimmed, create: false })
        onClose()
        return result
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        throw err
      }
    }, `Saving current setup as ${trimmed}`)
  }

  const includedSummary = preview
    ? [
        preview.counts.skills ? count(preview.counts.skills, "skill") : "",
        preview.counts.hooks ? count(preview.counts.hooks, "library hook") : "",
        preview.counts.agents ? count(preview.counts.agents, "subagent") : "",
        preview.counts.mcp ? count(preview.counts.mcp, "library MCP") : "",
        preview.counts.commands ? count(preview.counts.commands, "command") : "",
      ].filter(Boolean).join(" · ")
    : ""

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="flex max-h-[85vh] max-w-lg flex-col overflow-hidden" data-testid="save-current-profile-dialog">
        <DialogHeader>
          <DialogTitle>Save current setup as profile</DialogTitle>
          <DialogDescription>
            Preview supported items before creating a profile. Anything Packdeck keeps local is listed below.
          </DialogDescription>
        </DialogHeader>
        <form id="save-current-profile-form" onSubmit={save} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1">
          <label className="flex flex-col gap-1 text-xs font-medium">
            Profile name
            <Input
              aria-label="Profile name"
              value={name}
              disabled={state.busy}
              onChange={(event) => setName(event.target.value)}
              placeholder="e.g. Current setup"
            />
          </label>
          {error ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{error}</span>
                <Button type="button" variant="outline" size="xs" onClick={loadPreview}>Refresh preview</Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {loading ? (
            <p className="text-xs text-muted-foreground">Scanning active skills, hooks, subagents, MCP servers, and commands…</p>
          ) : preview ? (
            <>
              <section className="flex flex-col gap-1.5 rounded-lg border bg-card p-3" data-testid="capture-included">
                <div className="flex items-center justify-between gap-2">
                  <Cap className="min-w-0">Will be saved in this profile</Cap>
                  <Badge variant={preview.included.length ? "success" : "secondary"} className="shrink-0">
                    {preview.included.length ? includedSummary : "0 items"}
                  </Badge>
                </div>
                {preview.included.length ? (
                  <ul className="flex flex-col gap-1 text-xs">
                    {preview.included.map((item) => (
                      <li key={`${item.kind}:${item.packId}:${item.member.memberId ?? item.member.relativePath ?? item.name}`} className="flex flex-wrap items-center justify-between gap-2 rounded px-1.5 py-0.5 odd:bg-muted/40">
                        <span className="font-medium [overflow-wrap:anywhere]">{item.name}</span>
                        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <Badge variant="outline" className="px-1.5 py-0 text-[10px]">{KIND_LABELS[item.kind] ?? item.kind}</Badge>
                          <span>{item.packId}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">No supported active items were found. Turn on skills or add a pack first, or create an empty profile instead.</p>
                )}
              </section>

              <section className="flex flex-col gap-1.5 rounded-lg border bg-card p-3" data-testid="capture-omitted">
                <div className="flex items-center justify-between gap-2">
                  <Cap className="min-w-0">Not saved in this profile</Cap>
                  <Badge variant={preview.omitted.length ? "warning" : "secondary"} className="shrink-0">
                    {preview.omitted.length ? count(preview.omitted.length, "item") : "None"}
                  </Badge>
                </div>
                {preview.omitted.length ? (
                  <ul className="flex flex-col gap-1.5 text-xs">
                    {preview.omitted.map((item, idx) => (
                      <li key={`${item.reason}:${item.name}:${idx}`} className="flex flex-col gap-0.5 rounded border border-warning-border/50 bg-warning-soft/40 px-2 py-1.5">
                        {item.kind === "folder" ? (
                          <div className="flex items-start justify-between gap-2">
                            <span className="min-w-0 [overflow-wrap:anywhere] text-foreground">{item.detail}</span>
                            <Badge variant="warning" className="shrink-0 px-1.5 py-0 text-[10px]">{OMISSION_LABELS[item.reason]}</Badge>
                          </div>
                        ) : (
                          <>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium [overflow-wrap:anywhere]">{item.name}</span>
                              <Badge variant="warning" className="px-1.5 py-0 text-[10px]">{OMISSION_LABELS[item.reason]}</Badge>
                            </div>
                            <span className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{item.detail}</span>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">No local-only hooks, MCP servers, per-agent overrides, or duplicate names were omitted.</p>
                )}
              </section>

              <p className="text-xs text-muted-foreground">{preview.note}</p>
            </>
          ) : null}
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            form="save-current-profile-form"
            variant="brand"
            disabled={state.busy || loading || !preview || preview.members.length === 0 || !name.trim()}
          >
            Save profile
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
