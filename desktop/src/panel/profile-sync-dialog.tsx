import * as React from "react"

import { CheckIcon, CopyIcon, FileIcon, ShieldAlertIcon, ShieldCheckIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"

import { packChoiceOption, previewPartNames, unchangedButPicked } from "../../../src/preview-part-names.ts"
import type { ExportProfilesResult, ImportMode, ImportProfilesResult, ProfileImportPreview } from "../../../src/profile-sync"
import { count, request } from "./model"
import { usePanel } from "./panel-state"
import { Cap } from "./parts"

export type ProfileSyncMode = "export" | "import"

const STATUS_BADGE: Record<
  ProfileImportPreview["executablePartsNeedingApproval"][number]["localStatus"],
  { label: string; variant: "warning" | "destructive" | "success" | "secondary" }
> = {
  "pack-missing": { label: "Pack missing", variant: "warning" },
  "not-searched": { label: "Folder not listed", variant: "warning" },
  "not-read": { label: "File not read", variant: "warning" },
  "needs-yes": { label: "Needs approval", variant: "warning" },
  changed: { label: "Bytes changed", variant: "warning" },
  refused: { label: "Refused", variant: "destructive" },
  "already-approved-locally": { label: "Approved locally", variant: "success" },
}

function ExportPane({ onClose, first }: { onClose: () => void; first?: string }) {
  const { profiles, set } = usePanel()
  const [selected, setSelected] = React.useState<string[]>(first ? [first] : [])
  const [result, setResult] = React.useState<ExportProfilesResult | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState("")
  const [copied, setCopied] = React.useState(false)
  const seqRef = React.useRef(0)

  React.useEffect(() => {
    const seq = ++seqRef.current
    setLoading(true)
    setError("")
    setCopied(false)
    request("packdeck.profile.export", selected.length > 0 ? { profiles: selected } : {})
      .then(
        (answer: ExportProfilesResult) => {
          if (seqRef.current !== seq) return
          setResult(answer)
          setLoading(false)
        },
        (err: unknown) => {
          if (seqRef.current !== seq) return
          setResult(null)
          setError(err instanceof Error ? err.message : String(err))
          setLoading(false)
        },
      )
  }, [selected])

  const toggleProfile = (name: string) => {
    setSelected((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))
  }

  const copyJson = async () => {
    if (!result) return
    try {
      await navigator.clipboard.writeText(result.json)
      setCopied(true)
      set({ notice: "Copied portable profile JSON to clipboard." })
    } catch {
      setError("Could not copy to the clipboard. Select the JSON below and copy it manually.")
    }
  }

  const omitted = result?.bundle.omitted
  const tagKeyCount = result ? Object.keys(result.bundle.tags).length : 0

  return (
    <>
      <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12">
        <DialogTitle className="text-base font-semibold">Export profiles</DialogTitle>
        <DialogDescription>
          Deterministic portable JSON with pack sources, pinned commits, profile memberships, and tags.
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        <Alert className="border-success-border bg-success-soft text-success-foreground">
          <ShieldCheckIcon />
          <AlertDescription className="text-xs text-success-foreground">
            Excludes approvals.json, plugin-history.json, state.json, .code-views, local machine paths, and accounts.
          </AlertDescription>
        </Alert>

        {profiles.length > 1 ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Cap>Profiles included</Cap>
              {selected.length > 0 ? (
                <Button type="button" variant="ghost" size="xs" onClick={() => setSelected([])}>
                  Select all
                </Button>
              ) : (
                <span className="text-xs text-muted-foreground">All profiles</span>
              )}
            </div>
            <div className="flex flex-wrap gap-3 rounded-lg border bg-surface px-3 py-2">
              {profiles.map((profile) => (
                <label key={profile.name} className="flex cursor-pointer items-center gap-2 text-xs">
                  <Checkbox
                    checked={selected.includes(profile.name)}
                    onCheckedChange={() => toggleProfile(profile.name)}
                  />
                  <span>{profile.name}</span>
                </label>
              ))}
            </div>
          </div>
        ) : null}

        {error ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription className="text-xs">{error}</AlertDescription>
          </Alert>
        ) : null}

        {result ? (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="secondary">{count(result.bundle.profiles.length, "profile")}</Badge>
            <Badge variant="secondary">{count(result.bundle.packs.length, "pack source")}</Badge>
            <Badge variant="secondary">{count(tagKeyCount, "tag key")}</Badge>
            <span className="font-mono text-[11px] [overflow-wrap:anywhere]">sha256:{result.digest.slice(0, 16)}</span>
          </div>
        ) : null}

        {result && result.warnings.length > 0 ? (
          <Alert data-testid="profile-export-warnings" className="border-warning-border bg-warning-soft text-warning-foreground">
            <TriangleAlertIcon />
            <AlertDescription className="text-xs text-warning-foreground [overflow-wrap:anywhere]">
              {result.warnings.join(" ")}
            </AlertDescription>
          </Alert>
        ) : null}

        {omitted ? (
          <div className="rounded-lg border bg-surface px-3 py-2 text-xs text-muted-foreground">
            Omitted machine-local items:{" "}
            {[
              omitted.installedPackCount ? count(omitted.installedPackCount, "installed pack") : "",
              omitted.installedMembers ? count(omitted.installedMembers, "installed member") : "",
              omitted.localPackSources.length ? `${count(omitted.localPackSources.length, "local pack source")} path` : "",
              omitted.localTagKeys ? count(omitted.localTagKeys, "local tag key") : "",
              omitted.localTagValues ? count(omitted.localTagValues, "local tag value") : "",
            ].filter(Boolean).join(" · ")}
          </div>
        ) : null}

        <div className="flex flex-col gap-1.5">
          <label htmlFor="profile-export-json" className="text-xs font-medium">Portable JSON</label>
          <Textarea
            id="profile-export-json"
            readOnly
            value={loading ? "Preparing export…" : (result?.json ?? "")}
            className="field-sizing-fixed h-[260px] min-h-[160px] max-h-[360px] overflow-y-auto resize-y font-mono text-xs leading-relaxed"
            spellCheck={false}
          />
          <p className="text-xs text-muted-foreground">
            To write directly to a file, run <span className="font-mono">packdeck profile export --out profiles.json</span>.
          </p>
        </div>
      </div>
      <DialogFooter className="m-0 shrink-0 rounded-b-xl border-t bg-muted px-5 py-3">
        <Button type="button" variant="outline" onClick={onClose}>Close</Button>
        <Button type="button" variant="brand" disabled={!result || loading} onClick={() => void copyJson()}>
          {copied ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
          {copied ? "Copied JSON" : "Copy JSON"}
        </Button>
      </DialogFooter>
    </>
  )
}

function ImportPane({ onClose }: { onClose: () => void }) {
  const { set, run } = usePanel()
  const [json, setJson] = React.useState("")
  const [mode, setMode] = React.useState<ImportMode>("merge")
  const [preview, setPreview] = React.useState<ProfileImportPreview | null>(null)
  const [picks, setPicks] = React.useState<Record<string, string>>({})
  const [previewing, setPreviewing] = React.useState(false)
  const [importing, setImporting] = React.useState(false)
  const [error, setError] = React.useState("")
  const fileRef = React.useRef<HTMLInputElement>(null)

  const handleJsonChange = (next: string) => {
    setJson(next)
    setPreview(null)
    setError("")
  }

  const handleModeChange = (next: ImportMode) => {
    setMode(next)
    setPreview(null)
    setError("")
  }

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return
    try {
      const text = await file.text()
      handleJsonChange(text)
    } catch {
      setError("Could not read the selected file.")
    } finally {
      event.target.value = ""
    }
  }

  const runPreview = async () => {
    if (!json.trim()) {
      setError("Paste portable profile JSON or choose a JSON file first.")
      return
    }
    setPreviewing(true)
    setError("")
    try {
      const result = await request("packdeck.profile.import.preview", { json, mode }) as ProfileImportPreview
      setPreview(result)
      setPicks({})
    } catch (err) {
      setPreview(null)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewing(false)
    }
  }

  const picked = preview ? preview.packChoices.every((choice) => choice.packs.includes(picks[choice.id] ?? "")) : false

  const runApply = async () => {
    if (!preview || !preview.canApply || !picked) return
    setImporting(true)
    setError("")
    let started = false
    try {
      await run(async () => {
        started = true
        try {
          const result = await request("packdeck.profile.import.apply", {
            json,
            mode,
            digest: preview.digest,
            picks,
          }) as ImportProfilesResult
          const firstSelected = result.createdProfiles[0] ?? result.updatedProfiles[0] ?? result.unchangedProfiles[0]
          const summary = result.effects.length > 0 ? result.effects.join(". ") : "Profiles already matched this export."
          set({
            ...(firstSelected ? { selected: firstSelected, target: firstSelected } : {}),
            notice: summary,
          })
          onClose()
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
          throw err
        }
      }, "Importing profiles")
      if (!started) {
        setError("Another action is still running. Wait for it to finish and try again.")
      }
    } finally {
      setImporting(false)
    }
  }

  const freshApprovalParts = preview?.executablePartsNeedingApproval.filter((p) => p.requiresFreshApproval) ?? []
  const partName = React.useMemo(() => previewPartNames(preview?.executablePartsNeedingApproval ?? []), [preview])

  return (
    <>
      <DialogHeader className="shrink-0 border-b px-5 py-4 pr-12">
        <DialogTitle className="text-base font-semibold">Import profiles</DialogTitle>
        <DialogDescription>
          Preview missing packs, skill or part differences, and executable parts before importing. Packdeck never auto-fetches or auto-approves.
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="sr-only"
            aria-label="Choose profile export JSON file"
            onChange={(e) => void handleFile(e)}
          />
          <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
            <FileIcon data-icon="inline-start" />Choose JSON file
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <label htmlFor="profile-import-mode" className="text-xs text-muted-foreground">Mode</label>
            <NativeSelect
              id="profile-import-mode"
              size="sm"
              value={mode}
              onChange={(e) => handleModeChange(e.target.value as ImportMode)}
            >
              <NativeSelectOption value="merge">Merge (keep local)</NativeSelectOption>
              <NativeSelectOption value="replace">Replace members</NativeSelectOption>
            </NativeSelect>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="profile-import-json" className="text-xs font-medium">Portable profile JSON</label>
          <Textarea
            id="profile-import-json"
            placeholder='{"format": "packdeck-profiles", "version": 1, ...}'
            value={json}
            onChange={(e) => handleJsonChange(e.target.value)}
            className="field-sizing-fixed h-[120px] min-h-[96px] max-h-[240px] overflow-y-auto resize-y font-mono text-xs leading-relaxed"
            spellCheck={false}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-muted-foreground">
              {preview ? `Preview digest ${preview.digest.slice(0, 16)}` : "Run Preview to inspect changes before importing."}
            </span>
            <Button
              type="button"
              variant={preview ? "outline" : "brand"}
              size="sm"
              disabled={previewing || importing || !json.trim()}
              onClick={() => void runPreview()}
            >
              {previewing ? "Checking…" : "Preview import"}
            </Button>
          </div>
        </div>

        {error ? (
          <Alert variant="destructive">
            <TriangleAlertIcon />
            <AlertDescription className="text-xs [overflow-wrap:anywhere]">{error}</AlertDescription>
          </Alert>
        ) : null}

        {preview ? (
          <div data-testid="profile-import-preview" className="flex flex-col gap-3 rounded-lg border bg-surface p-3.5 text-xs">
            <Alert className={preview.canApply ? "border-warning-border bg-warning-soft text-warning-foreground" : "border-destructive/40 bg-destructive/10 text-destructive-foreground"}>
              <ShieldAlertIcon />
              <AlertDescription className="text-xs [overflow-wrap:anywhere]">
                {preview.warnings.join(" ")}
              </AlertDescription>
            </Alert>

            <section className="flex flex-col gap-1.5">
              <Cap>Profiles ({preview.profiles.length}) · Tags ({preview.tags.keysToAdd} new, {preview.tags.keysToUpdate} updated)</Cap>
              {preview.profiles.length ? (
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.profiles.map((entry) => {
                    const blocked = Boolean(entry.blockReason)
                    return (
                    <li key={entry.name} className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-2.5 py-1.5">
                      <span className="font-semibold [overflow-wrap:anywhere]">{entry.name}</span>
                      <Badge variant={blocked ? "destructive" : entry.action === "unchanged" ? "secondary" : "brand"}>
                        {blocked ? "Blocked" : entry.action === "create" ? "Create (off)" : entry.action === "update" ? "Update" : "Unchanged"}
                      </Badge>
                      <span className="text-muted-foreground">
                        +{entry.membersAdded}{entry.membersRemoved ? ` / -${entry.membersRemoved}` : ""}
                      </span>
                      {unchangedButPicked(preview, entry) ? (
                        <span className="text-muted-foreground">Members unchanged; the pack you pick can change which part loads</span>
                      ) : null}
                      {entry.blockDetail ? (
                        <span className="text-destructive-foreground">{entry.blockDetail}</span>
                      ) : null}
                      {entry.missingPackRefs.length ? (
                        <span className="text-warning-foreground">Missing pack: {entry.missingPackRefs.join(", ")}</span>
                      ) : null}
                      {entry.missingSkillRefs.length ? (
                        <span className="text-warning-foreground">Missing skill: {entry.missingSkillRefs.join(", ")}</span>
                      ) : null}
                      {entry.missingPartRefs.length ? (
                        <span className="text-warning-foreground">Missing part: {entry.missingPartRefs.join(", ")}</span>
                      ) : null}
                      {entry.uncheckedPartRefs.length ? (
                        <span className="text-warning-foreground">Not looked for, a folder could not be listed: {entry.uncheckedPartRefs.join(", ")}</span>
                      ) : null}
                      {entry.unreadPartRefs.length ? (
                        <span className="text-warning-foreground">Not checked, a file or folder could not be read: {entry.unreadPartRefs.join(", ")}</span>
                      ) : null}
                    </li>
                    )
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground">No profiles in this export.</p>
              )}
            </section>

            {preview.packChoices.length > 0 ? (
              <section className="flex flex-col gap-1.5" data-testid="profile-import-pack-choices">
                <Cap>Pick the pack that goes first ({preview.packChoices.length})</Cap>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.packChoices.map((choice) => (
                    <li key={choice.id} className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-2.5 py-1.5">
                      <label htmlFor={`pack-choice-${choice.id}`} className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        <span className="font-semibold">{choice.profile}</span>
                        <span className="text-muted-foreground"> · {choice.names.join(", ")}</span>
                      </label>
                      <NativeSelect
                        id={`pack-choice-${choice.id}`}
                        size="sm"
                        value={picks[choice.id] ?? ""}
                        onChange={(e) => setPicks((current) => ({ ...current, [choice.id]: e.target.value }))}
                      >
                        <NativeSelectOption value="">Choose</NativeSelectOption>
                        {choice.packs.map((packId) => (
                          <NativeSelectOption key={packId} value={packId}>{packChoiceOption(choice, packId)}</NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {preview.missingPacks.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                <Cap>Missing packs ({preview.missingPacks.length})</Cap>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.missingPacks.map((pack) => (
                    <li key={pack.id} className="flex flex-col gap-0.5 rounded-md border bg-background px-2.5 py-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold [overflow-wrap:anywhere]">{pack.id}</span>
                        {pack.commit ? <Badge variant="secondary" className="font-mono text-[10.5px]">@{pack.commit.slice(0, 7)}</Badge> : null}
                        <Badge variant="warning">{pack.reason === "local-source-omitted" ? "Local source omitted" : "Not installed"}</Badge>
                      </div>
                      <span className="text-muted-foreground [overflow-wrap:anywhere]">
                        {pack.source ? pack.source : "Add this pack manually before turning on its profiles."}
                        {pack.referencedByProfiles.length ? ` · Used by ${pack.referencedByProfiles.join(", ")}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {preview.commitDifferences.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                <Cap>Commit differences ({preview.commitDifferences.length})</Cap>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.commitDifferences.map((diff) => (
                    <li key={diff.id} className="flex flex-wrap items-center gap-2 rounded-md border bg-background px-2.5 py-1.5">
                      <span className="font-semibold [overflow-wrap:anywhere]">{diff.id}</span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        exported @{diff.exportedCommit?.slice(0, 7) ?? "none"} · local @{diff.localCommit?.slice(0, 7) ?? "none"}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {preview.skillDifferences.length > 0 || preview.partDifferences.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                <Cap>Skill and part differences</Cap>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.skillDifferences.map((diff) => (
                    <li key={`skill-${diff.packId}`} className="rounded-md border bg-background px-2.5 py-1.5 [overflow-wrap:anywhere]">
                      <span className="font-semibold">{diff.packId}</span>
                      {diff.missingLocally.length ? <div className="text-warning-foreground">Missing skills locally: {diff.missingLocally.join(", ")}</div> : null}
                      {diff.extraLocally.length ? <div className="text-muted-foreground">Extra skills locally: {diff.extraLocally.join(", ")}</div> : null}
                    </li>
                  ))}
                  {preview.partDifferences.map((diff) => (
                    <li key={`part-${diff.packId}`} className="rounded-md border bg-background px-2.5 py-1.5 [overflow-wrap:anywhere]">
                      <span className="font-semibold">{diff.packId}</span>
                      {diff.missingLocally.length ? <div className="text-warning-foreground">Missing parts locally: {diff.missingLocally.map((id) => partName(diff.packId, id)).join(", ")}</div> : null}
                      {diff.extraLocally.length ? <div className="text-muted-foreground">Extra parts locally: {diff.extraLocally.map((id) => partName(diff.packId, id)).join(", ")}</div> : null}
                      {diff.changedHash.map((ch) => (
                        <div key={ch.id} className="text-warning-foreground">
                          Changed {partName(diff.packId, ch.id)}: <span className="font-mono text-[11px]">exported {ch.exportedHash.slice(0, 12)} vs local {ch.localHash.slice(0, 12)}</span>
                        </div>
                      ))}
                      {diff.notCompared.map((item) => (
                        <div key={item.id} className="text-warning-foreground">
                          Not compared {partName(diff.packId, item.id)}: {item.reason}
                        </div>
                      ))}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            {preview.executablePartsNeedingApproval.length > 0 ? (
              <section className="flex flex-col gap-1.5">
                <Cap>
                  Executable parts ({freshApprovalParts.length} need fresh local exact-byte approval)
                </Cap>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {preview.executablePartsNeedingApproval.map((part) => {
                    const badge = STATUS_BADGE[part.localStatus]
                    const hash = part.localHash ?? part.exportedHash ?? "none"
                    return (
                      <li key={part.id} className="flex flex-col gap-0.5 rounded-md border bg-background px-2.5 py-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold [overflow-wrap:anywhere]">{part.packId} · {partName(part.packId, part.id)}</span>
                          <Badge variant={badge.variant}>{badge.label}</Badge>
                        </div>
                        <span className="text-muted-foreground [overflow-wrap:anywhere]">{part.config}</span>
                        <span className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">sha256:{hash}</span>
                        {part.refusedReason ? <span className="text-destructive-foreground [overflow-wrap:anywhere]">{part.refusedReason}</span> : null}
                      </li>
                    )
                  })}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
      <DialogFooter className="m-0 shrink-0 rounded-b-xl border-t bg-muted px-5 py-3">
        <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
        <Button
          type="button"
          variant="brand"
          disabled={!preview || !preview.canApply || !picked || importing || previewing}
          onClick={() => void runApply()}
        >
          {importing ? "Importing…" : "Import profiles"}
        </Button>
      </DialogFooter>
    </>
  )
}

// first is the profile an export starts with; without it every profile is included.
export function ProfileSyncDialog({ mode, onClose, first }: { mode: ProfileSyncMode; onClose: () => void; first?: string }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent className="flex max-h-[min(calc(100vh-2rem),calc(100vh-2*var(--window-caption-inset,0px)))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        {mode === "export" ? <ExportPane onClose={onClose} first={first} /> : <ImportPane onClose={onClose} />}
      </DialogContent>
    </Dialog>
  )
}
