// Slash command slide-over Inspector: Overview, duplicate & skill-collision warnings, Source markdown, and Tags.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CommandIcon, PlusIcon, TagIcon, TriangleAlertIcon, XIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import { canAddCommandToProfile, commandCanDirectToggle, commandIsOn, commandStatusLabel, commandTagKey } from "./hub-shared"
import { tagBadgeClass } from "./model"
import { usePanel, type InspectorTab } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

const CMD_TABS: Array<[InspectorTab, string]> = [
  ["overview", "Overview"],
  ["source", "Source"],
  ["tags", "Tags"],
]

export function CommandInspector({ commandId }: { commandId: string }) {
  const { state, set, commands, tags, target, labels, actions } = usePanel()
  const [tagDraft, setTagDraft] = React.useState("")

  const cmd = state.data ? (commands.find((item) => item.id === commandId) ?? null) : (state.commandRead?.command ?? null)
  const tab: InspectorTab = CMD_TABS.some(([id]) => id === state.inspectorTab) ? state.inspectorTab : "overview"
  const key = commandTagKey(commandId)
  const cmdTags = tags[key] ?? []
  const allLibraryTags = React.useMemo(
    () => (tab === "tags" ? [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)) : []),
    [tab, tags],
  )
  const busy = state.busy

  if (!cmd) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-base font-semibold">Slash command</DialogTitle>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Close inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
        <div className="text-xs text-muted-foreground">{state.readerError || "Command not found."}</div>
      </div>
    )
  }

  const canToggle = commandCanDirectToggle(cmd)
  const on = commandIsOn(cmd)
  const canAdd = canAddCommandToProfile(cmd, target)

  const addTag = () => {
    const clean = tagDraft.trim()
    if (!clean) return
    setTagDraft("")
    actions.setSkillTags(key, [...new Set([...cmdTags, clean])])
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2.5 border-b px-4 py-3.5">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-foreground">
            <CommandIcon className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <DialogTitle className="font-mono text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{cmd.slashName}</DialogTitle>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {cmd.sourceKind === "library" ? `Library pack · ${cmd.packId}` : cmd.relativePath}
            </div>
          </div>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Close inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {CMD_TABS.map(([id, label]) => (
            <Button
              key={id}
              type="button"
              variant={tab === id ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={tab === id}
              onClick={() => set({ inspectorTab: id })}
              className={tab === id ? "bg-brand-soft font-semibold text-brand-foreground" : "text-muted-foreground"}
            >
              {label}
            </Button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            {canAdd && target ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                data-focus-key={`command-add-profile:${cmd.id}`}
                onClick={() => actions.addEntityToProfile(target.name, cmd.packId, "command", cmd.id, cmd.name)}
              >
                <PlusIcon data-icon="inline-start" />Add to {target.name}
              </Button>
            ) : null}
            {canToggle ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">{commandStatusLabel(cmd)}</span>
                <PanelSwitch
                  checked={on}
                  label={`Switch command ${cmd.slashName}`}
                  disabled={busy}
                  onChange={() => actions.toggleCommand(cmd.id, !on)}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="doc-scroll min-h-0 flex-1 overflow-auto p-4">
        {tab === "overview" ? (
          <div data-testid="command-overview" className="flex flex-col gap-4">
            {cmd.description ? <p className="m-0 text-sm text-foreground">{cmd.description}</p> : null}

            {[...new Set(cmd.states.flatMap((s) => {
              if (!s.detail) return []
              if (cmd.sourceKind === "library") {
                const idx = s.detail.indexOf("Publication status unverified")
                return idx >= 0 ? [s.detail.slice(idx)] : []
              }
              return !s.canToggle || s.detail.includes("Publication status unverified") ? [s.detail] : []
            }))].map((detail, idx) => (
              <Alert
                key={`state-detail-${idx}`}
                variant={detail.startsWith("Conflict:") ? "destructive" : "default"}
                className={detail.startsWith("Conflict:") ? "py-2" : "border-warning-border bg-warning-soft/60 py-2"}
              >
                <TriangleAlertIcon className={detail.startsWith("Conflict:") ? "size-3.5" : "size-3.5 text-warning-foreground"} />
                <AlertDescription className={detail.startsWith("Conflict:") ? "text-xs" : "text-xs text-warning-foreground"}>{detail}</AlertDescription>
              </Alert>
            ))}

            {cmd.activeInProfiles?.length ? (
              <Alert className="py-2">
                <AlertDescription className="text-xs">
                  {cmd.quarantined
                    ? `Standalone file is quarantined, but generated profile copy remains active in: ${cmd.activeInProfiles.join(", ")}.`
                    : `Active in profile(s): ${cmd.activeInProfiles.join(", ")}.`}
                </AlertDescription>
              </Alert>
            ) : null}

            {cmd.skillCollision ? (
              <Alert className="border-warning-border bg-warning-soft/60 py-2">
                <TriangleAlertIcon className="size-3.5 text-warning-foreground" />
                <AlertDescription className="text-xs text-warning-foreground">
                  Command-vs-skill name collision: {cmd.skillCollision.detail}
                </AlertDescription>
              </Alert>
            ) : null}

            {cmd.duplicateStatus.status !== "unique" ? (
              <Alert variant={cmd.duplicateStatus.status === "active-duplicate" ? "destructive" : "default"} className="py-2">
                <TriangleAlertIcon className="size-3.5" />
                <AlertDescription className="text-xs">{cmd.duplicateStatus.detail}</AlertDescription>
              </Alert>
            ) : null}

            {cmd.deprecated ? (
              <Alert className="py-2">
                <AlertDescription className="text-xs">
                  Codex deprecated custom prompts in favor of skills. Packdeck still lets you inspect and toggle this prompt reversibly.
                </AlertDescription>
              </Alert>
            ) : null}

            <section className="flex flex-col gap-2">
              <Cap>Agents</Cap>
              <div className="flex flex-wrap gap-1.5">
                {cmd.harnesses.map((h) => (
                  <Badge key={h} variant="secondary" className="gap-1.5 px-2 py-1 text-xs font-normal">
                    <HarnessIcon harness={h} className="size-3.5" />
                    {labels[h] ?? h}
                  </Badge>
                ))}
              </div>
              {cmd.loadedBy?.length ? (
                <div className="text-[11px] text-muted-foreground">Loaded by: {cmd.loadedBy.join(", ")}</div>
              ) : null}
            </section>

            <section className="flex flex-col gap-1 rounded-lg border bg-surface/50 p-3 text-[11px] text-muted-foreground">
              <div>Source: <span className="font-mono break-all">{cmd.sourceFile}</span></div>
              <div>SHA-256: <span className="font-mono break-all">{cmd.sha256}</span></div>
              {cmd.notWritten ? <div className="text-warning-foreground">Note: {cmd.notWritten}</div> : null}
              {cmd.leftOut?.length ? <div className="text-warning-foreground">Left out: {cmd.leftOut.join(", ")}</div> : null}
            </section>
          </div>
        ) : tab === "source" ? (
          <pre data-testid="command-source" className="m-0 overflow-auto rounded-lg border bg-muted/60 p-3 font-mono text-[11.5px] whitespace-pre-wrap break-words text-foreground">
            {state.commandRead?.content ?? state.text ?? "Loading command source…"}
          </pre>
        ) : (
          <div data-testid="command-tags" className="flex flex-col gap-3">
            <Cap>Tags</Cap>
            <div className="flex flex-wrap gap-1.5">
              {cmdTags.length ? cmdTags.map((t) => (
                <Badge key={t} variant="outline" className={`gap-1 ${tagBadgeClass(t)}`}>
                  <TagIcon className="size-3" />{t}
                  <button
                    type="button"
                    aria-label={`Remove tag ${t}`}
                    className="ml-0.5 hover:text-destructive-foreground"
                    onClick={() => actions.setSkillTags(key, cmdTags.filter((x) => x !== t))}
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              )) : <span className="text-xs text-muted-foreground">No tags yet.</span>}
            </div>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); addTag() }}>
              <Input placeholder="Add a tag…" value={tagDraft} onChange={(e) => setTagDraft(e.target.value)} className="h-8 text-xs" />
              <Button type="submit" variant="outline" size="sm" disabled={busy || !tagDraft.trim()}>Add</Button>
            </form>
            {allLibraryTags.length ? (
              <div className="flex flex-wrap gap-1">
                {allLibraryTags.filter((t) => !cmdTags.includes(t)).slice(0, 12).map((t) => (
                  <Button key={t} type="button" variant="ghost" size="xs" className="h-6 text-[11px]" onClick={() => actions.setSkillTags(key, [...cmdTags, t])}>
                    + {t}
                  </Button>
                ))}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </div>
  )
}
