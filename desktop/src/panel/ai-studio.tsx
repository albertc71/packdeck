// Create: one calm box, one kept-space line, full-page frameless replies, and a separate Add pack dialog.
// Packdeck works out the job locally, never sends while a password/key is present or when unsure,
// shows the whole request in normal text including the five-line note added at sending, and reveals the paste box only after Copy.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, EllipsisIcon, FileIcon, Trash2Icon, XIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import { packShortName } from "../../../src/draft-title"
import { HARNESSES } from "../../../src/harness-registry"
import { ignoredLinkPartNotice } from "../../../src/ignored-link-part"
import type { DraftMod } from "../../../src/import-draft"
import { AskPackdeck } from "./ask-packdeck"
import { RouteChoicePanel, SourceChoicePanel, useCodePlugins, type RouteChoice, type SourceChoice } from "./code-choices"
import {
  activeCreateRoute,
  classifyCreateJob,
  CREATE_EXAMPLES,
  createSubmitDecision,
  describeCreateLine,
  extraSharedForJob,
  fullRequestText,
  pickEligibleRoute,
  preparedLinePrefix,
  selectableRowsForChoices,
  splitHighlightedWords,
  type CreateJob,
  type LineRouteJob,
  type SharedRequestKind,
} from "./create-rules"
import { CreateSkillPage, type DraftChecks, type DraftFinding } from "./create-skill-page"
import { MEDIUM, MENU, MENU_ITEM, ScreenHeading, SMALL } from "./home-parts"
import { DiffCard } from "./improve-diff"
import { count, isWholePackMember, OPEN_DRAFT, request, timeLeft, wordList, type DraftSummary, type InstalledSkill, type Member, type Pack } from "./model"
import { modLabel, modLine } from "./mods-model"
import { LiveText } from "./live-reply"
import { joinNotices } from "./notice-rule"
import { organizerBatch, receivedOrganizerReply, type OrganizerGroup, type OrganizerReply, type OrganizerRequest, type TagPick } from "./organizer-review"
import { StateBox } from "./panel-parts"
import { usePanel, viewOn, type AskRequest, type CreateSession, type Sending } from "./panel-state"
import { Cap, Note } from "./parts"
import { CapabilityReach } from "./reach-card"
import { saveAllowed } from "./save-rule"
import { SelectableList, type SelectableRow } from "./selectable-list"
import { routeLabel, type SendRoute } from "./send-rule"

export const AGENT_CHOICES = HARNESSES.filter((agent) => agent.profile !== "none").map((agent) => [agent.id, agent.display] as const)

const KIND_LABEL: Record<DraftSummary["kind"], string> = { build: "Build", import: "Review", mix: "Mix" }
const STATUS_LABEL: Record<DraftSummary["status"], string> = {
  staging: "Checking files",
  cancelling: "Stopping",
  failed: "Failed",
  waiting: "Waiting for your reply",
  ready: "Ready to save",
  blocked: "Needs a fix",
  saved: "Saved",
  cancelled: "Cancelled",
  expired: "Expired",
}

const REQUEST_TITLES: Record<string, string> = {
  security: "AI security review",
  compatibility: "AI compatibility review",
  fix: "Fix findings",
  revise: "Ask for a change",
  mix: "Mix profile request",
  build: "Build request",
}

export const statusLine = (d: DraftSummary) =>
  [KIND_LABEL[d.kind], STATUS_LABEL[d.status], routeLabel(d.route), OPEN_DRAFT.has(d.status) ? timeLeft(d.expires) : ""].filter(Boolean).join(", ")

const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])/
const importHasKnownName = (status: DraftSummary["status"], packId?: string | null) =>
  Boolean(packId) || (status !== "staging" && status !== "cancelling" && status !== "failed" && status !== "cancelled")
const failedCheckTitle = (kind: DraftSummary["kind"], title: string) =>
  kind === "import" ? (LOCAL_PATH.test(title) ? "Could not check this folder" : "Could not check this link") : "This draft failed"
function mixReplySentence(choices: ReadonlyArray<{ member?: Member }>, profiles?: readonly string[] | null): string {
  const packs = choices.filter((c) => c.member && isWholePackMember(c.member)).length
  const skills = choices.length - packs
  const subject = wordList([
    ...(packs > 0 ? [count(packs, "pack")] : []),
    ...(skills > 0 || packs === 0 ? [count(skills, "skill")] : []),
  ])
  const named = Array.isArray(profiles) ? profiles.map((p) => p.trim()).filter(Boolean) : []
  return `${subject} from ${named.length > 0 ? wordList(named) : "your profiles"}.`
}
const QUIET_LINK = "inline-flex items-center rounded-[7px] px-2 py-1 text-[13px] font-[550] text-brand-foreground outline-none hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand"
const CREATE_BOX = "block w-full [field-sizing:fixed] resize-none overflow-y-auto rounded-[14px] border border-input bg-background px-4 py-3.5 text-base leading-[1.5] text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.05)] dark:shadow-none outline-none placeholder:text-muted-foreground focus-visible:border-brand focus-visible:ring-3 focus-visible:ring-brand-soft disabled:cursor-not-allowed disabled:opacity-60"
const PREVIEW_DEBOUNCE_MS = 180

type OmittedFile = { path: string; reason: string }

type RequestMessage = {
  role: "request"
  at: number
  kind: string
  prompt: { id: string; version: number }
  sha256: string
  revision?: string
  bytes: number
  text: string
  sendSystem?: { version: number; text: string }
  sendAgent?: { version: number; text: string }
  sendNote?: { version: number; text: string }
  sendAgentNote?: { version: number; text: string }
  shared: { path: string; bytes: number }[]
  omitted: OmittedFile[]
  ask?: { text?: string; fix?: boolean; revise?: boolean; review?: string }
  sendable?: string[]
}

type ThreadMessage =
  | RequestMessage
  | { role: "reply"; at: number; kind: "reply" | "security" | "compatibility"; text: string; accepted: boolean; error?: string; thinking?: string; partial?: true }
  | { role: "event"; at: number; text: string }

type Thread = {
  id: string
  kind: DraftSummary["kind"]
  title: string
  closed?: { how: string; text: string }
  messages: ThreadMessage[]
}

type PreviewPayload = {
  sha256: string
  prompt: { id: string; version: number; text: string }
  sendSystem?: { version: number; text: string }
  sendAgent?: { version: number; text: string }
  sendNote?: { version: number; text: string }
  sendAgentNote?: { version: number; text: string }
  sendable?: string[]
  omitted?: OmittedFile[] | number
  unaudited?: number
  incompleteRoots?: string[]
  replyWarning?: string
  skills?: number
  snapshot?: string
  page?: number
}

const NO_CHECKS: DraftChecks = { findings: [], aiFindings: [], blockers: 0, warnings: 0, blocked: false, aiCompatibility: [] }
const WORKS_LABEL = { yes: "Works", partial: "Partly", no: "Does not work" } as const

function buildAttachChoices(installed: readonly InstalledSkill[], packs: readonly Pack[]) {
  return [
    ...installed.filter((skill) => !skill.isSymlink).map((skill) => ({ key: skill.key, name: skill.name, source: `${skill.rootId}: ${skill.relativePath}` })),
    ...packs.filter((pack) => !pack.id.startsWith("installed:")).flatMap((pack) => pack.skills.map((skill) => ({ key: skill.studioKey ?? `${pack.id}:${skill.relativePath ?? skill.name}`, name: skill.name, source: skill.studioKey ?? pack.id }))),
  ]
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall through so caller can report clipboard failure honestly */ }
  return false
}

function noteForRequest(
  req: { sendSystem?: { text: string }; sendAgent?: { text: string }; sendNote?: { text: string }; sendAgentNote?: { text: string } } | null | undefined,
  activeAgent?: string | null,
): string {
  if (!req) return ""
  if (activeAgent === "antigravity") {
    return req.sendAgentNote?.text ?? req.sendAgent?.text ?? req.sendNote?.text ?? req.sendSystem?.text ?? ""
  }
  const primary = req.sendNote?.text ?? req.sendSystem?.text ?? ""
  // If the person kept their own send-agent copy, show it with a build request too so no edited text goes unseen.
  const customAgent = req.sendAgent?.text
  return customAgent && customAgent !== primary ? [primary, customAgent].filter(Boolean).join("\n\n") : primary
}

function ReplySafetyNotices({
  checks,
  blockerFinding,
  codeFindings,
  skippedAgents,
  warningFindings,
  busy,
  onReadSafety,
  onFixSkipped,
}: {
  checks: DraftChecks | null
  blockerFinding?: DraftChecks["findings"][number]
  codeFindings: readonly DraftChecks["findings"][number][]
  skippedAgents: readonly NonNullable<NonNullable<DraftChecks["compatibility"]>["agents"]>[number][]
  warningFindings: readonly DraftChecks["findings"][number][]
  busy: boolean
  onReadSafety?: () => void
  onFixSkipped?: () => void
}) {
  if (!checks) return null
  const readButton = onReadSafety ? (
    <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} onClick={onReadSafety}>
      Read it
    </Button>
  ) : null
  const findingLocation = (finding: DraftFinding) =>
    finding.file ? `${finding.file}${finding.line ? `, line ${finding.line}` : ""}` : undefined
  const warningDetail = warningFindings.length > 0
    ? (() => {
        const where = findingLocation(warningFindings[0])
        const more = warningFindings.length > 1 ? `And ${count(warningFindings.length - 1, "more warning")}.` : undefined
        return where && more ? `${where}. ${more}` : (where ?? more)
      })()
    : undefined
  return (
    <>
      {checks.blocked && blockerFinding ? (
        <StateBox
          tone="bad"
          testId="reply-blocker"
          title={blockerFinding.message}
          detail={findingLocation(blockerFinding) ?? "Fix this before saving."}
        />
      ) : null}

      {codeFindings.map((finding, index) => (
        <StateBox key={`code-${index}`} tone="warn" testId="reply-code-warning" title={finding.message} detail="Off until you say yes.">
          {readButton}
        </StateBox>
      ))}

      {skippedAgents.map((agent) => (
        <StateBox
          key={agent.agent}
          tone="warn"
          title={
            <span className="inline-flex items-center gap-2">
              <HarnessIcon harness={agent.agent} className="size-4 shrink-0" />
              <span>{`${agent.label} would skip it`}</span>
            </span>
          }
        >
          {onFixSkipped ? (
            <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} disabled={busy} onClick={onFixSkipped}>
              Fix
            </Button>
          ) : null}
        </StateBox>
      ))}

      {checks.reach?.trifecta ? (
        <StateBox tone="warn" testId="reply-trifecta" title="Combined risk" detail="Private data, outside content and network access appear together.">
          {readButton}
        </StateBox>
      ) : warningFindings.length > 0 ? (
        <StateBox
          tone="warn"
          testId="reply-warning"
          title={warningFindings[0].message}
          detail={warningDetail}
        >
          {readButton}
        </StateBox>
      ) : null}
    </>
  )
}

function DraftModsSection({ mods, modWarning, className = "" }: { mods?: DraftMod[]; modWarning?: string; className?: string }) {
  if (!mods?.length) return null
  return (
    <section aria-label="Mods" className={`flex flex-col gap-1.5 text-xs ${className}`.trim()}>
      <Cap>Mods</Cap>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {mods.map((mod, i) => (
          <li key={i} className="flex items-baseline gap-2">
            <Badge variant={mod.problem ? "warning" : "secondary"}>{modLabel(mod)}</Badge>
            <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <b>{mod.plugin}</b>{" "}
              <span className="text-muted-foreground">
                {modLine(mod)}
                {mod.saved || mod.problem ? "" : ". Save leaves it out"}
              </span>
              <details className="mt-0.5 text-muted-foreground">
                <summary className="w-fit cursor-pointer">Details</summary>
                {modWarning ? <p className="m-0 mt-1">{modWarning}</p> : null}
                {mod.note ? <p className="m-0 mt-1">{mod.note}.</p> : null}
                {mod.declaredIn === "." ? null : (
                  <p className="m-0 mt-1">
                    Declared in{" "}
                    <span className="font-mono text-xs break-all">
                      {mod.root === "." ? mod.declaredIn : `${mod.root}/${mod.declaredIn}`}
                    </span>
                  </p>
                )}
              </details>
            </div>
          </li>
        ))}
      </ul>
    </section>
  )
}

function TidyNotices({
  omitted,
  unaudited,
  incompleteRoots,
  replyWarning,
}: {
  omitted?: number
  unaudited?: number
  incompleteRoots?: string[]
  replyWarning?: string
}) {
  const skippedNotice = [
    omitted && omitted > 0 ? `${count(omitted, "skill")} left out` : "",
    unaudited && unaudited > 0 ? `${count(unaudited, "skill")} not audited` : "",
  ].filter(Boolean).join(", ")
  if (!replyWarning && !incompleteRoots?.length && !skippedNotice) return null
  return (
    <div className="my-2 flex flex-col gap-2">
      {replyWarning ? (
        <div role="status" className="rounded-xl bg-warning-soft px-3.5 py-2.5 text-[13px] text-warning-foreground" data-testid="tidy-reply-warning">
          {replyWarning}
        </div>
      ) : null}
      {incompleteRoots?.length ? (
        <div role="status" className="rounded-xl bg-warning-soft px-3.5 py-2.5 text-[13px] text-warning-foreground" data-testid="tidy-incomplete-roots">
          {`The audit is incomplete for ${incompleteRoots.join(", ")}. It includes skills found within the scan limits and continues through the other roots.`}
        </div>
      ) : null}
      {skippedNotice ? (
        <p className="text-[13px] text-muted-foreground" data-testid="tidy-skipped-notice">
          {`${skippedNotice}.`}
        </p>
      ) : null}
    </div>
  )
}

function RequestPreview({ text, note, words, omitted }: { text: string; note?: string; words: string; omitted?: OmittedFile[] }) {
  const full = fullRequestText(text, note)
  const parts = React.useMemo(() => splitHighlightedWords(full, words), [full, words])
  return (
    <div className="mt-1 flex flex-col gap-2">
      <div
        role="region"
        aria-label="Request text"
        data-testid="create-request-text"
        tabIndex={0}
        className="max-h-[min(330px,calc(100vh-312px))] overflow-y-auto rounded-xl bg-muted px-4 py-3.5 font-sans text-[13px] leading-[1.6] whitespace-pre-wrap text-foreground outline-none focus-visible:outline-2 focus-visible:outline-brand [overflow-wrap:anywhere]"
      >
        {parts.map((part, index) =>
          part.mark ? (
            <mark key={index} className="-mx-1 rounded-[4px] bg-brand-soft px-1 py-0.5 font-[550] text-brand-foreground">
              {part.text}
            </mark>
          ) : (
            <React.Fragment key={index}>{part.text}</React.Fragment>
          ),
        )}
      </div>
      {omitted && omitted.length > 0 ? (
        <details className="text-[13px] text-muted-foreground" data-testid="request-omitted">
          <summary className="cursor-pointer font-medium text-foreground">{`${count(omitted.length, "file")} left out of this request`}</summary>
          <ul className="mt-1 ml-4 list-disc font-mono text-xs">
            {omitted.map((file, idx) => <li key={`${file.path}-${idx}`}>{`${file.path}: ${file.reason}`}</li>)}
          </ul>
        </details>
      ) : null}
    </div>
  )
}

function WritingStatus({ sending, liveInTab = false, onStop, onPermission }: {
  sending: Sending
  liveInTab?: boolean
  onStop: () => void
  onPermission?: (option: string) => void
}) {
  const [showLive, setShowLive] = React.useState(false)
  const [answered, setAnswered] = React.useState(0)
  const liveOutput = !liveInTab && Boolean(sending.reply || sending.thinking)
  return (
    <div className="mt-6 flex flex-col gap-3" data-testid="create-writing">
      <div role="status" aria-label="Send progress" className="flex items-center gap-2.5 text-sm text-foreground">
        <Spinner className="size-4 shrink-0 text-brand" />
        <button
          type="button"
          aria-expanded={liveOutput ? showLive : undefined}
          disabled={!liveOutput}
          onClick={() => setShowLive((open) => !open)}
          className="inline-flex items-center gap-1.5 rounded-md text-left font-medium text-foreground outline-none focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-default"
        >
          <span>{sending.cancelling ? `Stopping ${sending.label}…` : `${sending.label} is writing`}</span>
          {liveOutput ? <ChevronDownIcon className={`size-4 text-muted-foreground transition-transform duration-150 ${showLive ? "rotate-180" : ""}`} /> : null}
        </button>
        <Button
          variant="outline"
          size="sm"
          data-focus-key="cancel-send"
          disabled={sending.cancelling}
          onClick={onStop}
          className="ml-auto h-8 rounded-lg px-3 text-[13px]"
        >
          Stop
        </Button>
      </div>

      {sending.permission && onPermission ? (
        <div role="group" aria-label="Antigravity permission" className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3.5 text-sm">
          <b role="status" className="font-semibold [overflow-wrap:anywhere]">{`Antigravity asks: ${sending.permission.title}`}</b>
          {sending.permission.detail ? (
            <pre aria-label="What it asks to do" tabIndex={0} className="max-h-[240px] overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
              {sending.permission.detail}
            </pre>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {sending.permission.options.map((option) => (
              <Button
                key={option.id}
                variant="outline"
                size="sm"
                disabled={answered === sending.permission!.number}
                onClick={() => {
                  setAnswered(sending.permission!.number)
                  onPermission(option.id)
                }}
              >
                {option.name}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {showLive && liveOutput ? <LiveText sending={sending} /> : null}
    </div>
  )
}

function DraftsCorner({ inThread = false }: { inThread?: boolean }) {
  const { state, set, run, actions } = usePanel()
  const openDrafts = state.drafts.filter((d) => OPEN_DRAFT.has(d.status))
  const hasDrafts = state.drafts.length > 0
  const hasPastQuestions = state.ask.list.length > 0
  if (!hasDrafts && !hasPastQuestions) return null

  const triggerLabel = openDrafts.length > 0
    ? count(openDrafts.length, "draft")
    : hasDrafts
      ? "Drafts"
      : "Past questions"

  const openSavedAsk = (convId: string) => void run(async () => {
    const conv = await request("packdeck.ask.get", { id: convId })
    actions.updateAsk({ current: conv, shown: null, text: "", pasted: "" })
    set({ view: "studio", thread: "", compose: "ask", reader: null, sharedSwitch: null })
  }, "Opening conversation")

  return (
    <div className="shrink-0">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              data-testid="drafts-button"
              data-focus-key="open-drafts"
              className="rounded-[7px] px-2 py-1 text-[13px] font-[550] text-sidebar-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
            />
          }
        >
          {triggerLabel}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-[320px] rounded-xl p-1.5">
          {inThread ? (
            <>
              <DropdownMenuItem className={MENU_ITEM} onClick={() => actions.resetCreateSession()}>
                New request
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}
          {state.drafts.map((d) => {
            const label = d.kind === "import" && importHasKnownName(d.status)
              ? (packShortName(undefined, d.title) || KIND_LABEL[d.kind])
              : (d.title || KIND_LABEL[d.kind])
            const status = state.sending[d.id] ? "Writing" : STATUS_LABEL[d.status]
            return (
              <DropdownMenuItem
                key={d.id}
                className="flex min-h-10 items-center gap-3 rounded-lg px-2.5 py-2"
                onClick={() => actions.openThread(d.id)}
              >
                <span className="min-w-0 flex-1 truncate font-[550] text-foreground">{label}</span>
                <span className="shrink-0 text-[13px] text-muted-foreground">{status}</span>
              </DropdownMenuItem>
            )
          })}
          {hasPastQuestions ? (
            <>
              {hasDrafts ? <DropdownMenuSeparator /> : null}
              <div className="px-2.5 py-1 text-xs font-medium text-muted-foreground">Past questions</div>
              {state.ask.list.map((conv) => (
                <DropdownMenuItem
                  key={conv.id}
                  className="flex min-h-10 items-center gap-3 rounded-lg px-2.5 py-2"
                  onClick={() => openSavedAsk(conv.id)}
                >
                  <span className="min-w-0 flex-1 truncate font-[550] text-foreground">{conv.title || "Question"}</span>
                  <span className="shrink-0 text-[13px] text-muted-foreground">{count(conv.messages, "message")}</span>
                </DropdownMenuItem>
              ))}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function ManualPasteBox({
  value,
  disabled,
  copyFailed = false,
  primary = true,
  onChange,
  onCheck,
}: {
  value: string
  disabled: boolean
  copyFailed?: boolean
  primary?: boolean
  onChange: (value: string) => void
  onCheck: () => void
}) {
  return (
    <div className="mt-5 flex flex-col gap-3" data-testid="create-paste-box">
      {copyFailed ? (
        <div role="alert" className="text-sm text-destructive-foreground">
          Could not copy to the clipboard. Copy the request above, then paste the AI’s whole reply here.
        </div>
      ) : (
        <div className="text-sm text-foreground">Copied. Paste the AI’s whole reply here.</div>
      )}
      <Textarea
        aria-label="Paste the reply"
        placeholder="Paste the reply"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-[96px] min-h-[96px] max-h-[180px] [field-sizing:fixed] resize-none overflow-y-auto rounded-[14px] border border-input bg-background px-4 py-3 text-sm leading-relaxed"
      />
      <div>
        <Button variant={primary ? "brand" : "outline"} className={MEDIUM} data-focus-key="check-reply" disabled={disabled || !value.trim()} onClick={onCheck}>
          Check the reply
        </Button>
      </div>
    </div>
  )
}

// Shared draft loading, staging wait, and choice validation for CreateThreadView and AddPackThread.
function useDraftThread(id: string, autoValidateImport: boolean) {
  const { state, set, actions, packFor } = usePanel()
  const summary = state.drafts.find((d) => d.id === id)
  const open = summary ? OPEN_DRAFT.has(summary.status) : false
  const [thread, setThread] = React.useState<Thread | null>(null)
  const [draft, setDraft] = React.useState<any>(null)
  const [validatingChoices, setValidatingChoices] = React.useState(false)
  const waiting = React.useRef(false)
  const validateSeq = React.useRef(0)
  const inFlightValidations = React.useRef(0)
  const autoValidated = React.useRef(false)

  React.useEffect(() => {
    let live = true
    void (async () => {
      const t = await request("packdeck.thread.get", { id }).catch(() => null)
      let d: any = null
      if (open && summary?.status !== "staging" && summary?.status !== "cancelling") {
        const answer = await (window.packdeckRequestWithNotes?.("packdeck.draft.inspect", { id })
          ?? request("packdeck.draft.inspect", { id }).then((value) => ({ ok: true, value, notes: [] as string[] }))).catch(() => null)
        if (answer?.notes?.length) set((s) => ({ notice: joinNotices(s.notice, ...answer.notes) }))
        d = answer?.ok ? answer.value : null
      }
      if (live) { setThread(t); setDraft(d) }
    })()
    return () => { live = false }
  }, [id, state.drafts])

  React.useEffect(() => {
    if (summary?.status !== "staging" || waiting.current) return
    waiting.current = true
    void request("packdeck.draft.wait", { id }).catch(() => undefined).finally(() => {
      waiting.current = false
      void actions.refreshDrafts()
    })
  }, [id, summary?.status])

  const preview = summary?.kind === "build" ? draft?.preview : draft
  const checks: DraftChecks | null = preview?.checks ?? null
  const listRows: SelectableRow[] = React.useMemo(
    () => selectableRowsForChoices(preview?.choices ?? [], (packId) => packFor(packId)?.id ?? packId),
    [preview?.choices, packFor],
  )
  const checkedSelection: string[] | null = summary?.kind === "build" ? null : preview?.selection ?? null
  const [chosen, setChosen] = React.useState<string[]>(checkedSelection ?? listRows.filter((r) => !r.requiresCodeApproval).map((r) => r.id))
  const selectionKey = JSON.stringify(checkedSelection)
  const choiceCodesKey = JSON.stringify(listRows.map((c) => c.id))
  const lastSyncedSelectionKey = React.useRef<string>(selectionKey)

  const validateSelection = (codes: string[]) => {
    const seq = ++validateSeq.current
    inFlightValidations.current++
    setValidatingChoices(true)
    void request("packdeck.draft.validate", { id, reply: { selection: codes } }).then(
      async (updated) => {
        inFlightValidations.current = Math.max(0, inFlightValidations.current - 1)
        // Always record the server write so a later draft refresh does not restore cleared ticks.
        lastSyncedSelectionKey.current = JSON.stringify(updated?.selection ?? null)
        if (validateSeq.current !== seq) return
        setDraft(updated)
        setValidatingChoices(false)
        await actions.refreshDrafts()
      },
      (error: unknown) => {
        inFlightValidations.current = Math.max(0, inFlightValidations.current - 1)
        if (validateSeq.current !== seq) return
        setValidatingChoices(false)
        set({ error: (error as Error)?.message || String(error) })
      },
    )
  }

  React.useEffect(() => {
    if (inFlightValidations.current > 0) return
    if (checkedSelection) {
      if (selectionKey !== lastSyncedSelectionKey.current) {
        lastSyncedSelectionKey.current = selectionKey
        setChosen(checkedSelection)
      }
    } else if (autoValidateImport && summary?.kind === "import" && listRows.length > 0 && !autoValidated.current && !checks?.blocked) {
      const allCodes = listRows.filter((r) => !r.requiresCodeApproval).map((c) => c.id)
      autoValidated.current = true
      setChosen(allCodes)
      if (allCodes.length) validateSelection(allCodes)
    }
  }, [selectionKey, choiceCodesKey, summary?.kind, checks?.blocked, autoValidateImport])

  const onChoicesChange = (next: string[]) => {
    setChosen(next)
    if (!summary || summary.kind === "build") return
    if (next.length === 0) {
      // Invalidate any in-flight validation so an earlier tick cannot snap back after clearing all boxes.
      validateSeq.current++
      setValidatingChoices(false)
      return
    }
    validateSelection(next)
  }

  return {
    summary,
    open,
    thread,
    setThread,
    draft,
    setDraft,
    preview,
    checks,
    listRows,
    checkedSelection,
    chosen,
    validatingChoices,
    onChoicesChange,
  }
}

// Reusable readable-request card for prepared draft requests (waiting, fix, review, Add pack AI review).
function PreparedRequestPanel({
  id,
  msg,
  title,
  words,
  defaultOpen = true,
  primary = true,
  busy,
  sending,
  allowCodeRoutes = false,
  onDismiss,
  onSent,
  onChecked,
  onManualPasteChange,
}: {
  id: string
  msg: RequestMessage
  title?: string
  words: string
  defaultOpen?: boolean
  primary?: boolean
  busy: boolean
  sending: boolean
  allowCodeRoutes?: boolean
  onDismiss?: () => void
  onSent?: () => void
  onChecked?: () => void
  onManualPasteChange?: (open: boolean) => void
}) {
  const { state, set, run, actions, recentRoutes } = usePanel()
  const [requestOpen, setRequestOpen] = React.useState(defaultOpen)
  const [manualPasteOpen, setManualPasteOpen] = React.useState(false)
  const [copyFailed, setCopyFailed] = React.useState(false)
  const [pastedReply, setPastedReply] = React.useState("")
  const [routeChoice, setRouteChoice] = React.useState<RouteChoice | null>(null)
  const prevMsgRef = React.useRef<{ sha256: string; revision?: string }>({ sha256: msg.sha256, revision: msg.revision })

  React.useEffect(() => {
    if (defaultOpen) setRequestOpen(true)
  }, [defaultOpen])

  React.useEffect(() => {
    onManualPasteChange?.(manualPasteOpen)
  }, [manualPasteOpen, onManualPasteChange])

  React.useEffect(() => {
    if (prevMsgRef.current.sha256 !== msg.sha256 || prevMsgRef.current.revision !== msg.revision) {
      prevMsgRef.current = { sha256: msg.sha256, revision: msg.revision }
      setPastedReply("")
      setRouteChoice(null)
    }
  }, [msg.sha256, msg.revision])

  const codeRoutes = useCodePlugins("route", Boolean(allowCodeRoutes && !msg.ask?.revise))
  const routesLoaded = state.routes !== null
  const activeRoute = pickEligibleRoute(msg.sendable ?? [], state.routes, state.createAi, recentRoutes)
  const linePrefix = preparedLinePrefix(msg.kind)
  const sharedExtra = extraSharedForJob(msg.kind as SharedRequestKind)

  const handleCopy = async () => {
    const ok = await copyToClipboard(msg.text)
    setCopyFailed(!ok)
    setManualPasteOpen(true)
    if (!ok) setRequestOpen(true)
    set({ error: "" })
  }

  const handleSend = () => {
    if (!activeRoute || busy || sending) return
    void actions.send(id, msg, activeRoute).then((checked) => {
      if (checked) onSent?.()
    })
  }

  const handleCheckManual = () => void run(async () => {
    if (!pastedReply.trim()) throw new Error("Paste the AI's reply first.")
    const isReview = msg.kind === "security" || msg.kind === "compatibility"
    if (isReview) {
      await request("packdeck.draft.check", { id, review: { kind: msg.kind, reply: pastedReply } })
    } else {
      await request("packdeck.draft.validate", {
        id,
        reply: pastedReply,
        revise: msg.ask?.revise === true,
        request: msg.sha256,
        revision: msg.revision,
        text: msg.ask?.text,
      })
    }
    setManualPasteOpen(false)
    setCopyFailed(false)
    setPastedReply("")
    onChecked?.()
  }, "Checking the reply")

  const chooseCodeRoute = (pluginId: string) => void run(async () => {
    setRouteChoice(null)
    const choice: RouteChoice = await request("packdeck.route.choose", { id, route: pluginId, ...msg.ask })
    if (choice.request !== msg.sha256) throw new Error("The request changed since it was shown. Open it again.")
    setRouteChoice(choice)
  }, "Checking AI route")

  return (
    <div className="mt-4 flex flex-col gap-2" data-testid="prepared-request" data-request-kind={msg.kind}>
      {title ? (
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-[600] text-foreground">{title}</span>
          {onDismiss ? (
            <button type="button" className={`${QUIET_LINK} ml-auto`} onClick={onDismiss}>
              Close
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="flex min-h-8 flex-wrap items-center gap-1.5 text-[13px] text-muted-foreground" data-testid="prepared-request-line">
        {!routesLoaded ? (
          <>
            <span>{sharedExtra ? `Checking connected AIs (shares ${sharedExtra})…` : "Checking connected AIs…"}</span>
            <span className="ml-auto flex items-center gap-1">
              <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>Copy the request</button>
              <button type="button" aria-expanded={requestOpen} className={QUIET_LINK} onClick={() => setRequestOpen((v) => !v)}>
                {requestOpen ? "Hide request" : "Read request"}
              </button>
            </span>
          </>
        ) : activeRoute ? (
          <>
            <button
              type="button"
              aria-expanded={requestOpen}
              onClick={() => setRequestOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-[7px] py-1 pr-1.5 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
            >
              <span>{linePrefix}</span>
              <HarnessIcon harness={activeRoute.agent} className="size-4 shrink-0" />
              <b className="font-medium text-foreground">{activeRoute.label}</b>
              <ChevronDownIcon className={`size-3.5 transition-transform duration-150 ${requestOpen ? "rotate-180" : ""}`} />
            </button>
            <span className="ml-auto flex items-center gap-1">
              <button type="button" className={QUIET_LINK} onClick={() => actions.openSettingsPage(null, { focusCreateAi: true })}>Change AI</button>
              <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>Copy</button>
              <Button variant={primary && !manualPasteOpen ? "brand" : "outline"} size="sm" disabled={busy || sending} onClick={handleSend}>
                Send
              </Button>
            </span>
          </>
        ) : (
          <>
            <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
              Connect an AI
            </button>
            <span>or</span>
            <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>
              Copy the request
            </button>
            {sharedExtra ? <span>{`(includes ${sharedExtra})`}</span> : null}
            <button type="button" aria-expanded={requestOpen} className={`${QUIET_LINK} ml-auto`} onClick={() => setRequestOpen((v) => !v)}>
              {requestOpen ? "Hide request" : "Read request"}
            </button>
          </>
        )}
      </div>

      {requestOpen ? (
        <>
          <RequestPreview text={msg.text} note={noteForRequest(msg, activeRoute?.agent)} words={words} omitted={msg.omitted} />
          {codeRoutes.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-2">
              {codeRoutes.map((pluginId) => (
                <Button key={pluginId} variant="outline" size="sm" disabled={busy || sending} onClick={() => chooseCodeRoute(pluginId)}>
                  {`Choose with ${pluginId}`}
                </Button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {routeChoice ? (
        <RouteChoicePanel
          choice={routeChoice}
          busy={busy || sending}
          onCancel={() => setRouteChoice(null)}
          onSend={() => {
            const chosenRoute = routeChoice
            setRouteChoice(null)
            void actions.send(
              id,
              msg,
              { agent: chosenRoute.agent, label: routeLabel(chosenRoute.backend), route: chosenRoute.backend, state: "ready", model: chosenRoute.model },
              { route: chosenRoute.plugin.id, destination: chosenRoute.destination },
            ).then((checked) => {
              if (checked) onSent?.()
            })
          }}
        />
      ) : null}

      {manualPasteOpen ? (
        <ManualPasteBox
          value={pastedReply}
          disabled={busy || sending}
          copyFailed={copyFailed}
          primary={primary}
          onChange={setPastedReply}
          onCheck={handleCheckManual}
        />
      ) : null}
    </div>
  )
}

export function Studio() {
  const { state, actions } = usePanel()
  React.useEffect(() => {
    void actions.loadRoutes()
    void actions.refreshAsk()
  }, [])
  const planInCreate = state.compose === "plan" && state.data?.askPanel === "studio" && viewOn(state.data, "ask-packdeck")
  const askActive = state.compose === "ask" && !state.thread && (Boolean(state.ask.current) || Boolean(state.sending.ask))
  const tidyActive = state.compose === "organize" && !state.thread && (Boolean(state.organizer) || Boolean(state.sending.organizer))

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
      {state.thread ? (
        <CreateThreadView key={state.thread} id={state.thread} />
      ) : planInCreate ? (
        <div className="mx-auto w-[min(680px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-7 pb-12">
          <div className="mb-3 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => actions.resetCreateSession()}
              className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
            >
              <ChevronLeftIcon className="size-[17px]" />
              Create
            </button>
            <DraftsCorner inThread />
          </div>
          <AskPackdeck />
        </div>
      ) : askActive ? (
        <CreateAskView />
      ) : tidyActive ? (
        <CreateTidyView />
      ) : (
        <CreateStart />
      )}
    </div>
  )
}

function CreateStart() {
  const { state, set, run, actions, profiles, profilesError, recentRoutes, installed, packs } = usePanel()
  const session = state.createSession
  const hintId = React.useId()
  const inputRef = React.useRef<HTMLTextAreaElement>(null)
  const attachChoices = React.useMemo(() => buildAttachChoices(installed, packs), [installed, packs])
  const [preview, setPreview] = React.useState<{ key: string; data: PreviewPayload | null; error: string; loading: boolean }>({
    key: "",
    data: null,
    error: "",
    loading: false,
  })
  const [tidyNonce, setTidyNonce] = React.useState(0)
  const [catalog, setCatalog] = React.useState<{ source: string; entries: Array<{ name: string; description: string; stageable: boolean; refused: string | null }> } | null>(null)
  const previewSeq = React.useRef(0)
  const inFlightKeyRef = React.useRef("")
  const prevOpenRef = React.useRef(session.requestOpen)
  const trimmedText = session.text.trim()
  const prevTextRef = React.useRef(trimmedText)

  const enabledAgents = AGENT_CHOICES.filter(([id]) => !state.data?.pluginsOff?.includes(`agent:${id}`))
  const targetAgents = enabledAgents.map(([id]) => id).filter((id) => !state.createAgentsExcluded.includes(id))
  const effectiveJob: CreateJob = session.jobOverride ?? classifyCreateJob(session.text)
  const mixReady = session.mixReady && Boolean(session.mixName.trim()) && session.mixProfiles.length > 0

  const line = describeCreateLine({
    text: session.text,
    jobOverride: session.jobOverride,
    routes: state.routes,
    preferredRoute: state.createAi,
    recentRoutes,
    mixReady,
    mixName: session.mixName,
    mixProfiles: session.mixProfiles,
    targetAgentsCount: targetAgents.length,
    shareLibrary: state.ask.library,
    attachment: Boolean(state.ask.attachment),
  })

  const previewable =
    effectiveJob === "build-skill"
    || effectiveJob === "build-plugin"
    || effectiveJob === "ask"
    || effectiveJob === "tidy"
    || (effectiveJob === "mix" && mixReady)

  const previewKey = effectiveJob === "tidy"
    ? JSON.stringify(["tidy", tidyNonce])
    : effectiveJob === "mix"
      ? JSON.stringify(["mix", trimmedText, session.mixName.trim(), session.mixProfiles])
      : effectiveJob === "ask"
        ? JSON.stringify(["ask", trimmedText, state.ask.library, state.ask.attachment])
        : JSON.stringify([effectiveJob, trimmedText, targetAgents])

  const loadPreview = React.useCallback(async (job: CreateJob, text: string, agents: string[]): Promise<PreviewPayload> => {
    const clean = text.trim()
    if (job === "build-skill" || job === "build-plugin") {
      return (await request("packdeck.create.preview", {
        text: clean,
        agents,
        kind: job === "build-plugin" ? "plugin" : "skill",
      })) as PreviewPayload
    }
    if (job === "mix") {
      return (await request("packdeck.create.preview", {
        text: clean,
        kind: "mix",
        name: session.mixName.trim(),
        profiles: session.mixProfiles,
      })) as PreviewPayload
    }
    if (job === "ask") {
      return (await request("packdeck.ask.request", {
        conversation: null,
        text: clean,
        library: state.ask.library,
        attachment: state.ask.attachment || undefined,
      })) as PreviewPayload
    }
    if (job === "tidy") {
      return (await request("packdeck.organize.request", { page: 0 })) as PreviewPayload
    }
    throw new Error("No AI request is needed for this.")
  }, [state.ask.library, state.ask.attachment, session.mixName, session.mixProfiles])

  React.useEffect(() => {
    const wasOpen = prevOpenRef.current
    const textChanged = prevTextRef.current !== trimmedText
    prevOpenRef.current = session.requestOpen
    prevTextRef.current = trimmedText

    if (!session.requestOpen || !previewable || !trimmedText || line.kind === "credential" || line.kind === "no-agents") {
      return
    }
    if (inFlightKeyRef.current === previewKey || (preview.key === previewKey && preview.data && !preview.error)) {
      return
    }

    const fetchNow = () => {
      const seq = ++previewSeq.current
      inFlightKeyRef.current = previewKey
      const sameJobPrefix = `["${effectiveJob}",`
      setPreview((prev) => ({
        key: previewKey,
        data: prev.key === previewKey || (wasOpen && prev.key.startsWith(sameJobPrefix)) ? prev.data : null,
        error: "",
        loading: true,
      }))
      void loadPreview(effectiveJob, trimmedText, targetAgents).then(
        (data) => {
          if (previewSeq.current !== seq) return
          inFlightKeyRef.current = ""
          setPreview({ key: previewKey, data, error: "", loading: false })
        },
        (error: unknown) => {
          if (previewSeq.current !== seq) return
          inFlightKeyRef.current = ""
          setPreview({ key: previewKey, data: null, error: (error as Error)?.message || String(error), loading: false })
        },
      )
    }

    if (wasOpen && textChanged && effectiveJob !== "tidy") {
      const timer = setTimeout(fetchNow, PREVIEW_DEBOUNCE_MS)
      return () => clearTimeout(timer)
    }
    fetchNow()
  }, [session.requestOpen, previewable, previewKey, effectiveJob, trimmedText, targetAgents.join(","), line.kind, loadPreview])

  const previewStale = session.requestOpen && (preview.key !== previewKey || !preview.data || preview.loading)
  const example = CREATE_EXAMPLES[session.exampleIndex % CREATE_EXAMPLES.length]

  const stageLink = (link: string, entry?: string) => void run(async () => {
    const started = await request("packdeck.draft.import", { source: link, ...(entry ? { entry } : {}) })
    if (started?.kind === "catalog") {
      setCatalog(started)
      return
    }
    setCatalog(null)
    actions.resetCreateSession()
    set({ thread: started.id })
  }, "Checking link")

  const executeJob = async (
    job: Exclude<CreateJob, "unclear">,
    route: SendRoute | null,
    overrideText?: string,
  ) => {
    const text = (overrideText ?? session.text).trim()
    if (!text) return
    // Compare against any request already shown for these words, even after the user folded it closed.
    const shownDigest = preview.key === previewKey && preview.data ? preview.data.sha256 : undefined

    if (job === "build-skill" || job === "build-plugin") {
      if (!route) return
      let staged: { draftId: string; message: RequestMessage; changed: boolean } | null = null
      await run(async () => {
        const draft = await request("packdeck.draft.build", { text, agents: targetAgents, kind: job === "build-plugin" ? "plugin" : "skill" })
        const req = await request("packdeck.draft.request", { id: draft.id })
        const thread: Thread | null = await request("packdeck.thread.get", { id: draft.id })
        const msg = [...(thread?.messages ?? [])].reverse().find((m): m is RequestMessage => m.role === "request")
        const changed = Boolean(shownDigest && req?.sha256 && req.sha256 !== shownDigest)
        actions.resetCreateSession()
        set({ thread: draft.id, openThreadRequest: changed })
        if (msg) staged = { draftId: draft.id, message: msg, changed }
      }, job === "build-plugin" ? "Starting plugin" : "Starting skill")
      const built = staged as { draftId: string; message: RequestMessage; changed: boolean } | null
      if (built && !built.changed) {
        const sendRoute = pickEligibleRoute(built.message.sendable ?? [], state.routes, state.createAi, recentRoutes) ?? route
        void actions.send(built.draftId, built.message, sendRoute)
      } else if (built?.changed) {
        set({ notice: "The request changed before sending. Review the updated request and send it again." })
      }
      return
    }

    if (job === "ask") {
      if (!route) return
      const currentKey = JSON.stringify(["ask", text, state.ask.library, state.ask.attachment])
      const savedJob = session.jobOverride
      const savedJobText = session.jobOverrideText
      const hadShown = Boolean(shownDigest)
      let asked: AskRequest | null = null
      await run(async () => {
        const shown = (preview.key === currentKey && preview.data
          ? preview.data
          : await request("packdeck.ask.request", { conversation: null, text, library: state.ask.library, attachment: state.ask.attachment || undefined })) as AskRequest
        actions.updateAsk({ current: null, text, shown, pasted: "" })
        actions.resetCreateSession()
        set({ compose: "ask" })
        asked = shown
      }, "Preparing question")
      if (asked) {
        const sendRoute = pickEligibleRoute((asked as AskRequest).sendable ?? [], state.routes, state.createAi, recentRoutes) ?? route
        void actions.sendAsk(sendRoute, { current: null, shown: asked, text, library: state.ask.library, attachment: state.ask.attachment }).then((status) => {
          if (status === "checked") return
          // Keep the person's first question when a send fails, stops, or is refused; open the updated request when stale or previously read.
          set((s) => (!s.ask.current && !s.createSession.text.trim()
            ? {
                createSession: {
                  ...s.createSession,
                  text,
                  jobOverride: savedJob ?? "ask",
                  jobOverrideText: savedJobText ?? text,
                  requestOpen: status === "stale-preview" || hadShown,
                },
              }
            : {}))
        })
      }
      return
    }

    if (job === "tidy") {
      if (!route) return
      let shownOrg: { next: OrganizerRequest; changed: boolean } | null = null
      await run(async () => {
        const next = (await request("packdeck.organize.request", { page: 0 })) as OrganizerRequest
        const reply = next.reply ?? null
        const changed = Boolean(shownDigest && next.sha256 !== shownDigest)
        actions.resetCreateSession()
        set((s) => ({
          compose: "organize",
          openThreadRequest: changed,
          ...(reply ? receivedOrganizerReply(s.organizerSelections, next, reply) : { organizer: { shown: next, reply, picked: [] } }),
        }))
        shownOrg = { next, changed }
      }, "Reading your skills")
      const org = shownOrg as { next: OrganizerRequest; changed: boolean } | null
      if (org && org.changed) {
        set({ notice: "The request changed before sending. Review the updated request and send it again." })
        return
      }
      if (org && org.next.skills > 0 && !org.next.reply) {
        const sendRoute = pickEligibleRoute(org.next.sendable ?? [], state.routes, state.createAi, recentRoutes) ?? route
        void actions.sendOrganizer(org.next.sha256, org.next.snapshot, org.next.page, sendRoute)
      }
      return
    }

    if (job === "mix") {
      if (!session.mixReady || !session.mixName.trim() || session.mixProfiles.length === 0) {
        actions.updateCreateSession({ mixSetupOpen: true, manualPasteOpen: false, jobOverride: "mix" })
        return
      }
      if (!route) return
      let stagedMix: { draftId: string; message?: RequestMessage; changed: boolean } | null = null
      await run(async () => {
        const draft = await request("packdeck.draft.mix", { name: session.mixName.trim(), profiles: session.mixProfiles })
        const req = await request("packdeck.draft.request", { id: draft.id, text })
        const thread: Thread | null = await request("packdeck.thread.get", { id: draft.id })
        const msg = [...(thread?.messages ?? [])].reverse().find((m): m is RequestMessage => m.role === "request")
        const changed = Boolean(shownDigest && req?.sha256 && req.sha256 !== shownDigest)
        actions.resetCreateSession()
        set({ thread: draft.id, openThreadRequest: changed })
        stagedMix = { draftId: draft.id, message: msg, changed }
      }, "Staging profile mix")
      const mix = stagedMix as { draftId: string; message?: RequestMessage; changed: boolean } | null
      if (mix?.message && !mix.changed) {
        const sendRoute = pickEligibleRoute(mix.message.sendable ?? [], state.routes, state.createAi, recentRoutes) ?? route
        void actions.send(mix.draftId, mix.message, sendRoute)
      } else if (mix?.changed) {
        set({ notice: "The request changed before sending. Review the updated request and send it again." })
      }
    }
  }

  const handleEnter = (composing = false) => {
    const decision = createSubmitDecision({
      text: session.text,
      jobOverride: session.jobOverride,
      routes: state.routes,
      preferredRoute: state.createAi,
      recentRoutes,
      composing,
      busy: state.busy,
      sending: false,
      mixName: session.mixName,
      mixProfiles: session.mixProfiles,
      mixReady,
      targetAgentsCount: targetAgents.length,
      previewOpen: session.requestOpen,
      previewStale,
    })

    if (decision.action === "ignore" || decision.action === "block") return
    if (decision.action === "clarify") {
      actions.updateCreateSession({ askClarify: true })
      return
    }
    if (decision.action === "mix-setup") {
      actions.updateCreateSession({ mixSetupOpen: true, manualPasteOpen: false, jobOverride: "mix" })
      return
    }
    if (decision.action === "check-pack") {
      if (decision.sourceKind === "folder") {
        void run(async () => {
          const draft = await request("packdeck.draft.folder", { path: decision.source })
          actions.resetCreateSession()
          set({ thread: draft.id })
        }, "Checking folder")
      } else {
        stageLink(decision.source)
      }
      return
    }
    if (decision.action === "refresh") {
      const seq = ++previewSeq.current
      inFlightKeyRef.current = previewKey
      setPreview((prev) => ({ ...prev, loading: true, error: "" }))
      void loadPreview(effectiveJob, trimmedText, targetAgents).then(
        (data) => {
          if (previewSeq.current !== seq) return
          inFlightKeyRef.current = ""
          setPreview({ key: previewKey, data, error: "", loading: false })
        },
        (error: unknown) => {
          if (previewSeq.current !== seq) return
          inFlightKeyRef.current = ""
          setPreview({ key: previewKey, data: null, error: (error as Error)?.message || String(error), loading: false })
        },
      )
      return
    }
    void executeJob(decision.job, decision.route)
  }

  const handleCopy = async () => {
    if (!previewable || !trimmedText) return
    try {
      const data = preview.key === previewKey && preview.data ? preview.data : await loadPreview(effectiveJob, trimmedText, targetAgents)
      setPreview({ key: previewKey, data, error: "", loading: false })
      const ok = await copyToClipboard(data.prompt.text)
      actions.updateCreateSession({
        manualPasteOpen: true,
        manualCopyFailed: !ok,
        copiedSha256: data.sha256,
        pastedReply: "",
        ...(ok ? {} : { requestOpen: true }),
      })
      set({ error: "" })
    } catch (error) {
      set({ error: (error as Error)?.message || String(error) })
    }
  }

  const handleCheckPasted = () => {
    const pasted = session.pastedReply
    if (!pasted.trim()) return
    const copiedDigest = session.copiedSha256
    const refuseChangedCopy = async (fresh?: PreviewPayload | null): Promise<never> => {
      const next = fresh ?? (await loadPreview(effectiveJob, trimmedText, targetAgents).catch(() => null))
      if (next) setPreview({ key: previewKey, data: next, error: "", loading: false })
      actions.updateCreateSession({ requestOpen: true, stagedDraftId: null, stagedDraftKey: "" })
      throw new Error("The request changed since you copied it. Review and copy the updated request, then paste the reply to it.")
    }
    const staleDraftPattern = /no such (?:build )?draft|expired|preview changed|stage again/i
    void run(async () => {
      if (effectiveJob === "build-skill" || effectiveJob === "build-plugin" || effectiveJob === "mix") {
        const isMix = effectiveJob === "mix"
        if (copiedDigest) {
          const fresh = await loadPreview(effectiveJob, trimmedText, targetAgents)
          if (fresh.sha256 !== copiedDigest) await refuseChangedCopy(fresh)
        }
        const stageKey = isMix
          ? JSON.stringify(["mix", trimmedText, session.mixName.trim(), session.mixProfiles])
          : JSON.stringify([effectiveJob, trimmedText, targetAgents])
        const closedInList = session.stagedDraftId ? state.drafts.some((d) => d.id === session.stagedDraftId && !OPEN_DRAFT.has(d.status)) : false
        const existing = session.stagedDraftId && session.stagedDraftKey === stageKey && !closedInList
          ? session.stagedDraftId
          : null

        const stageFresh = async (): Promise<string> => {
          const draft = isMix
            ? (await request("packdeck.draft.mix", { name: session.mixName.trim(), profiles: session.mixProfiles }) as { id: string })
            : (await request("packdeck.draft.build", { text: trimmedText, agents: targetAgents, kind: effectiveJob === "build-plugin" ? "plugin" : "skill" }) as { id: string })
          const req = await request("packdeck.draft.request", isMix ? { id: draft.id, text: trimmedText } : { id: draft.id }) as { sha256?: string }
          actions.updateCreateSession({ stagedDraftId: draft.id, stagedDraftKey: stageKey })
          if (copiedDigest && req?.sha256 && req.sha256 !== copiedDigest) await refuseChangedCopy()
          return draft.id
        }

        let draftId: string
        let reused = false
        if (existing) {
          let matches = true
          try {
            const req = await request("packdeck.draft.request", isMix ? { id: existing, text: trimmedText } : { id: existing }) as { sha256?: string }
            if (copiedDigest && req?.sha256 && req.sha256 !== copiedDigest) matches = false
          } catch {
            matches = false
          }
          if (matches) {
            draftId = existing
            reused = true
          } else {
            actions.updateCreateSession({ stagedDraftId: null, stagedDraftKey: "" })
            draftId = await stageFresh()
          }
        } else {
          draftId = await stageFresh()
        }

        try {
          await request("packdeck.draft.validate", { id: draftId, reply: pasted })
        } catch (error) {
          const message = (error as Error)?.message ?? ""
          if (staleDraftPattern.test(message)) {
            actions.updateCreateSession({ stagedDraftId: null, stagedDraftKey: "" })
            if (reused) {
              const replacementId = await stageFresh()
              try {
                await request("packdeck.draft.validate", { id: replacementId, reply: pasted })
                draftId = replacementId
              } catch (retryError) {
                if (staleDraftPattern.test((retryError as Error)?.message ?? "")) {
                  actions.updateCreateSession({ stagedDraftId: null, stagedDraftKey: "" })
                }
                void actions.refreshDrafts()
                throw retryError
              }
            } else {
              void actions.refreshDrafts()
              throw error
            }
          } else {
            void actions.refreshDrafts()
            throw error
          }
        }
        actions.resetCreateSession()
        set({ thread: draftId })
        return
      }
      if (effectiveJob === "ask") {
        const shown = (preview.data ?? (await loadPreview("ask", trimmedText, targetAgents))) as AskRequest
        const result = await request("packdeck.ask.reply", { conversation: null, text: trimmedText, library: state.ask.library, attachment: state.ask.attachment || undefined, request: copiedDigest ?? shown.sha256, reply: pasted })
        if (result.status === "stale-preview") {
          const fresh = await loadPreview("ask", trimmedText, targetAgents).catch(() => null)
          if (fresh) setPreview({ key: previewKey, data: fresh, error: "", loading: false })
          actions.updateCreateSession({ requestOpen: true })
          throw new Error(result.message)
        }
        await actions.keepAsk(result)
        actions.resetCreateSession()
        set({ compose: "ask" })
        return
      }
      if (effectiveJob === "tidy") {
        const shown = (preview.data ?? (await loadPreview("tidy", trimmedText, targetAgents))) as OrganizerRequest
        try {
          const checked: OrganizerReply = await request("packdeck.organize.check", { reply: pasted, request: copiedDigest ?? shown.sha256, snapshot: shown.snapshot, page: shown.page })
          actions.resetCreateSession()
          set((s) => ({ compose: "organize", ...receivedOrganizerReply(s.organizerSelections, shown, checked) }))
        } catch (error) {
          if (/library changed/i.test((error as Error)?.message ?? "")) {
            const fresh = await loadPreview("tidy", trimmedText, targetAgents).catch(() => null)
            if (fresh) setPreview({ key: previewKey, data: fresh, error: "", loading: false })
            actions.updateCreateSession({ requestOpen: true })
          }
          throw error
        }
      }
    }, "Checking the reply")
  }

  const profileRows: SelectableRow[] = profiles.map((p) => ({
    id: p.name,
    label: p.name,
    extra: count(p.members.length, "item"),
  }))

  const activeAgent = line.kind === "ready" ? line.route.agent : null
  const previewNote = noteForRequest(preview.data, activeAgent)

  return (
    <>
      <div className="flex min-h-10 items-center justify-end px-5 pt-3.5 max-[700px]:px-4">
        <DraftsCorner />
      </div>
      <div className="mx-auto w-[min(560px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-[clamp(16px,16vh,140px)] pb-12" data-testid="create-start">
        <ScreenHeading className="text-2xl">What do you want to do?</ScreenHeading>

        <div className="mt-4">
          <span id={hintId} className="sr-only">Press Enter to send. Press Shift+Enter to add a new line.</span>
          <textarea
            ref={inputRef}
            aria-label="What do you want to do?"
            aria-describedby={hintId}
            data-testid="create-input"
            placeholder={example.text}
            value={session.text}
            disabled={state.busy}
            onChange={(e) => {
              const next = e.target.value
              const trimmed = next.trim()
              const patch: Partial<CreateSession> = { text: next, askClarify: false }
              if (!trimmed) {
                Object.assign(patch, {
                  jobOverride: null,
                  jobOverrideText: null,
                  requestOpen: false,
                  mixSetupOpen: false,
                  mixReady: false,
                  manualPasteOpen: false,
                  manualCopyFailed: false,
                  copiedSha256: null,
                  pastedReply: "",
                  stagedDraftId: null,
                  stagedDraftKey: "",
                })
              } else if (session.jobOverride && !session.mixSetupOpen && !session.mixReady) {
                if (session.jobOverrideText !== null && trimmed !== session.jobOverrideText) {
                  patch.jobOverride = null
                  patch.jobOverrideText = null
                  patch.stagedDraftId = null
                  patch.stagedDraftKey = ""
                } else if (session.jobOverrideText === null) {
                  const inferred = classifyCreateJob(next)
                  const bothBuilds = (session.jobOverride === "build-skill" || session.jobOverride === "build-plugin")
                    && (inferred === "build-skill" || inferred === "build-plugin")
                  if (inferred !== "unclear" && inferred !== session.jobOverride && !bothBuilds) {
                    patch.jobOverride = null
                    patch.stagedDraftId = null
                    patch.stagedDraftKey = ""
                  }
                }
              } else if (session.stagedDraftId) {
                patch.stagedDraftId = null
                patch.stagedDraftKey = ""
              }
              actions.updateCreateSession(patch)
              if (catalog) setCatalog(null)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                handleEnter(Boolean((e.nativeEvent as KeyboardEvent).isComposing))
              }
            }}
            className={`${CREATE_BOX} h-[98px] min-h-[98px] max-h-[98px]`}
          />
        </div>

        {/* Kept-space line below the box so layout never jumps as the user types or opens the request. */}
        <div className="mt-2 flex min-h-8 flex-wrap items-center gap-1 px-0.5 text-[13px] text-muted-foreground" data-testid="create-line">
          {line.kind === "empty" ? null : line.kind === "no-ai-empty" ? (
            <>
              <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
                Connect an AI
              </button>
              <span>to send from here</span>
            </>
          ) : line.kind === "no-ai-typed" ? (
            <>
              <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
                Connect an AI
              </button>
              <span>or</span>
              <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>
                Copy the request
              </button>
              {previewable ? (
                <button
                  type="button"
                  aria-expanded={session.requestOpen}
                  className={`${QUIET_LINK} ml-auto`}
                  onClick={() => actions.updateCreateSession({ requestOpen: !session.requestOpen })}
                >
                  {session.requestOpen ? "Hide request" : "Read request"}
                </button>
              ) : null}
            </>
          ) : line.kind === "credential" ? (
            <span role="alert" className="text-warning-foreground">{line.text}</span>
          ) : line.kind === "no-agents" ? (
            <span className="text-warning-foreground">{line.text}</span>
          ) : line.kind === "ready" ? (
            <>
              <button
                type="button"
                aria-expanded={session.requestOpen}
                data-testid="create-line-toggle"
                onClick={() => actions.updateCreateSession({ requestOpen: !session.requestOpen })}
                className="inline-flex items-center gap-1.5 rounded-[7px] py-1 pr-1.5 text-left text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                <span>{line.prefix}</span>
                <HarnessIcon harness={line.route.agent} className="size-4 shrink-0" />
                <b className="font-medium text-foreground">{line.route.label}</b>
                <ChevronDownIcon className={`size-3.5 shrink-0 transition-transform duration-150 ${session.requestOpen ? "rotate-180" : ""}`} />
              </button>
              {session.requestOpen ? (
                <span className="ml-auto flex items-center gap-1">
                  {effectiveJob === "tidy" ? (
                    <button type="button" className={QUIET_LINK} onClick={() => setTidyNonce((n) => n + 1)}>
                      Read the library again
                    </button>
                  ) : null}
                  <button type="button" className={QUIET_LINK} onClick={() => actions.openSettingsPage(null, { focusCreateAi: true })}>
                    Change AI
                  </button>
                  <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>
                    Copy
                  </button>
                </span>
              ) : null}
            </>
          ) : line.kind === "checking" ? (
            <>
              <span>{line.text}</span>
              {previewable ? (
                <span className="ml-auto flex items-center gap-1">
                  <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>
                    Copy the request
                  </button>
                  <button
                    type="button"
                    aria-expanded={session.requestOpen}
                    className={QUIET_LINK}
                    onClick={() => actions.updateCreateSession({ requestOpen: !session.requestOpen })}
                  >
                    {session.requestOpen ? "Hide request" : "Read request"}
                  </button>
                </span>
              ) : null}
            </>
          ) : (
            <span>{line.text}</span>
          )}
        </div>

        {/* Compact summary of chosen Mix profile & sources after Continue */}
        {mixReady && !session.mixSetupOpen && effectiveJob === "mix" ? (
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground" data-testid="create-mix-summary">
            <span>{`Mixing into ${session.mixName.trim()} from ${session.mixProfiles.join(", ")}`}</span>
            <button type="button" className={QUIET_LINK} onClick={() => actions.updateCreateSession({ mixSetupOpen: true, manualPasteOpen: false })}>
              Edit
            </button>
            <button
              type="button"
              className={QUIET_LINK}
              onClick={() => actions.updateCreateSession({ mixReady: false, mixSetupOpen: false, jobOverride: null, jobOverrideText: null, requestOpen: false })}
            >
              Clear
            </button>
          </div>
        ) : null}

        {/* Full request preview in normal reading text, including the fixed five-line note added at sending. */}
        {session.requestOpen && previewable && session.text.trim() && line.kind !== "credential" && line.kind !== "no-agents" ? (
          <>
            {effectiveJob === "ask" ? (
              <div className="mt-2 mb-1 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
                <label className="inline-flex items-center gap-2">
                  <Checkbox
                    aria-label="Share my skill list"
                    checked={state.ask.library}
                    disabled={state.busy}
                    onCheckedChange={(on) => actions.updateAsk({ library: Boolean(on), shown: null, pasted: "" })}
                  />
                  <span>Share my skill list</span>
                </label>
                <label className="inline-flex items-center gap-2">
                  <span>Attach a skill</span>
                  <NativeSelect
                    aria-label="Attach a skill"
                    size="sm"
                    className="max-w-[240px]"
                    value={state.ask.attachment}
                    disabled={state.busy}
                    onChange={(e) => actions.updateAsk({ attachment: e.target.value, shown: null, pasted: "" })}
                  >
                    <NativeSelectOption value="">None</NativeSelectOption>
                    {attachChoices.map((item) => <NativeSelectOption key={item.key} value={item.key}>{`${item.name} (${item.source})`}</NativeSelectOption>)}
                  </NativeSelect>
                </label>
              </div>
            ) : null}
            {preview.key === previewKey && preview.error ? (
              <StateBox tone="bad" title="Could not build the request" detail={preview.error} />
            ) : preview.data && preview.key.startsWith(`["${effectiveJob}",`) ? (
              <>
                {effectiveJob === "tidy" ? (
                  <TidyNotices
                    omitted={typeof preview.data.omitted === "number" ? preview.data.omitted : undefined}
                    unaudited={preview.data.unaudited}
                    incompleteRoots={preview.data.incompleteRoots}
                    replyWarning={preview.data.replyWarning}
                  />
                ) : null}
                <RequestPreview
                  text={preview.data.prompt.text}
                  note={previewNote}
                  words={session.text}
                  omitted={Array.isArray(preview.data.omitted) ? preview.data.omitted : undefined}
                />
              </>
            ) : (
              <div className="mt-2 flex items-center gap-2 text-[13px] text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>Preparing the request…</span>
              </div>
            )}
          </>
        ) : null}

        {/* One clarifying question when Packdeck is unsure of the job. Choosing sets the job without sending. */}
        {session.askClarify ? (
          <div className="mt-6 flex flex-col gap-3" data-testid="create-clarify">
            <div className="text-sm text-foreground">Make a new skill, or look in the ones you have?</div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                className={MEDIUM}
                onClick={() => {
                  actions.updateCreateSession({ jobOverride: "build-skill", jobOverrideText: session.text.trim(), askClarify: false })
                  inputRef.current?.focus()
                }}
              >
                Make a skill
              </Button>
              <Button
                variant="outline"
                className={MEDIUM}
                onClick={() => {
                  actions.updateCreateSession({ jobOverride: "ask", jobOverrideText: session.text.trim(), askClarify: false })
                  inputRef.current?.focus()
                }}
              >
                Look in mine
              </Button>
            </div>
          </div>
        ) : null}

        {/* Mix asks in the chat for a name and source profiles before anything is previewed or sent. */}
        {session.mixSetupOpen ? (
          <div className="mt-6 flex flex-col gap-3" data-testid="create-mix-setup">
            <div className="text-sm text-foreground">What should the new profile be called, and which profiles should it mix from?</div>
            <Input
              aria-label="New profile name"
              placeholder="New profile name"
              value={session.mixName}
              disabled={state.busy}
              onChange={(e) => actions.updateCreateSession({ mixName: e.target.value })}
              className="h-9 max-w-[320px] rounded-[9px]"
            />
            {profiles.length > 0 ? (
              <SelectableList
                ariaLabel="Source profiles"
                items={profileRows}
                selectedIds={session.mixProfiles}
                onChange={(next) => actions.updateCreateSession({ mixProfiles: next })}
                disabled={state.busy}
                searchPlaceholder="Find a profile"
              />
            ) : (
              <p className="text-[13px] text-muted-foreground">
                {profilesError ? "Your profiles could not be read." : "Create a profile on Home first."}
              </p>
            )}
            <div className="mt-1 flex flex-wrap gap-2">
              <Button
                variant="brand"
                className={MEDIUM}
                disabled={state.busy || !session.mixName.trim() || session.mixProfiles.length === 0}
                onClick={() => {
                  actions.updateCreateSession({
                    mixSetupOpen: false,
                    mixReady: true,
                    jobOverride: "mix",
                    jobOverrideText: session.text.trim() || null,
                    ...(session.text.trim() ? {} : { text: `Mix ${session.mixName.trim()}` }),
                  })
                  inputRef.current?.focus()
                }}
              >
                Continue
              </Button>
              <Button
                variant="outline"
                className={MEDIUM}
                disabled={state.busy}
                onClick={() => actions.updateCreateSession({ mixSetupOpen: false, mixReady: false, jobOverride: null, jobOverrideText: null })}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}

        {/* Marketplace catalog entries when checking a link that lists multiple packs. */}
        {catalog ? (
          <div className="mt-6 flex flex-col gap-2" data-testid="create-catalog">
            <div className="text-sm font-medium text-foreground">{`This link lists ${count(catalog.entries.length, "entry")}`}</div>
            <ul className="m-0 flex list-none flex-col p-0">
              {catalog.entries.map((entry) => (
                <li key={entry.name} className="flex min-h-11 items-center gap-3 border-t border-border py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <b className="font-[550] text-foreground">{entry.name}</b>
                    <div className="truncate text-[13px] text-muted-foreground">{entry.refused ?? entry.description}</div>
                  </div>
                  <Button size="sm" variant="outline" disabled={state.busy || !entry.stageable} onClick={() => stageLink(catalog.source, entry.name)}>
                    Review
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {/* Paste box appears only after clicking Copy by hand. */}
        {session.manualPasteOpen ? (
          <ManualPasteBox
            value={session.pastedReply}
            disabled={state.busy}
            copyFailed={session.manualCopyFailed}
            onChange={(value) => actions.updateCreateSession({ pastedReply: value })}
            onCheck={handleCheckPasted}
          />
        ) : null}
      </div>
    </>
  )
}

function CreateThreadView({ id }: { id: string }) {
  const { state, set, run, actions, profiles, profilesError, forgetDescriptions, recentRoutes } = usePanel()
  const busy = state.busy
  const {
    summary,
    open,
    thread,
    setThread,
    draft,
    preview,
    checks,
    listRows,
    checkedSelection,
    chosen,
    validatingChoices,
    onChoicesChange,
  } = useDraftThread(id, true)

  const [viewingSkillPage, setViewingSkillPage] = React.useState(false)
  const [skillPageParts, setSkillPageParts] = React.useState<string[]>([])
  const [saved, setSaved] = React.useState<{ id?: string; name?: string; libraryOnly?: boolean } | null>(null)
  const [comparedHash, setComparedHash] = React.useState<string | null>(null)
  const [preparedRequest, setPreparedRequest] = React.useState<RequestMessage | null>(null)
  const [waitingPasteOpen, setWaitingPasteOpen] = React.useState(false)
  const [followUpRequestOpen, setFollowUpRequestOpen] = React.useState(false)

  React.useEffect(() => {
    if (summary?.status !== "waiting") setWaitingPasteOpen(false)
  }, [summary?.status])
  const [followUpRequest, setFollowUpRequest] = React.useState<RequestMessage | null>(null)
  const [followUpPasteOpen, setFollowUpPasteOpen] = React.useState(false)
  const [followUpCopyFailed, setFollowUpCopyFailed] = React.useState(false)
  const [followUpPasted, setFollowUpPasted] = React.useState("")
  const [showStoppedText, setShowStoppedText] = React.useState(false)
  const followHintId = React.useId()

  const followUp = state.draftFollowUps[id] ?? ""
  const messages = thread?.messages ?? []
  const lastRequest = [...messages].reverse().find((m): m is RequestMessage => m.role === "request")
  const lastReply = [...messages].reverse().find((m): m is Extract<ThreadMessage, { role: "reply" }> => m.role === "reply")
  const sending = state.sending[id]
  const sent = state.sent[id]

  if (!summary) {
    return (
      <div className="mx-auto w-[min(560px,calc(100%-64px))] pt-11">
        <Note>This draft is gone.</Note>
      </div>
    )
  }

  // Prepares a draft request and opens it for review without auto-sending.
  const prepareDraftRequest = async (input: Record<string, unknown>) => {
    let created: RequestMessage | undefined
    await run(async () => {
      await request("packdeck.draft.request", { id, ...input })
      const t: Thread | null = await request("packdeck.thread.get", { id })
      if (t) {
        setThread(t)
        created = [...t.messages].reverse().find((m): m is RequestMessage => m.role === "request")
      }
    }, "Preparing request")
    if (!created) return
    setViewingSkillPage(false)
    setPreparedRequest(created)
  }

  const save = () => void run(async () => {
    const result = await request("packdeck.draft.confirm", summary.kind === "build" ? { id, hash: preview?.hash } : { id })
    forgetDescriptions()
    setSaved(result)
    setViewingSkillPage(false)
    setPreparedRequest(null)
  }, summary.kind === "mix" ? "Saving profile" : "Saving to Library")

  const cancelDraft = () => void run(async () => {
    await request("packdeck.draft.cancel", { id })
    setViewingSkillPage(false)
    setPreparedRequest(null)
  }, "Cancelling draft")

  const deleteDraft = () => void run(async () => {
    await request("packdeck.thread.delete", { id })
    actions.setDraftFollowUp(id, "")
    set({ thread: "" })
  }, "Deleting draft")

  const canSave = saveAllowed(summary.kind, checks ?? (summary.kind === "mix" ? NO_CHECKS : null), checkedSelection, chosen)
  const compared = !draft?.improvedFrom || comparedHash === preview?.hash

  const openSkillPage = (parts: string[] = []) => {
    setSkillPageParts(parts)
    setViewingSkillPage(true)
  }

  if (viewingSkillPage && preview && summary.kind !== "mix") {
    return (
      <CreateSkillPage
        key={`${id}:${skillPageParts.join(",")}`}
        id={id}
        draft={draft}
        checks={checks}
        busy={busy}
        open={open}
        canSave={canSave}
        compared={compared}
        initialParts={skillPageParts}
        onCompared={setComparedHash}
        onBack={() => setViewingSkillPage(false)}
        onSave={save}
        onAsk={(input) => void prepareDraftRequest(input)}
        onCancelDraft={cancelDraft}
        onDeleteDraft={deleteDraft}
      />
    )
  }

  const followJob: Exclude<LineRouteJob, "unclear"> = summary.kind === "mix" ? "mix" : "revise"
  const followLine = describeCreateLine({
    text: followUp,
    jobOverride: followJob,
    routes: state.routes,
    preferredRoute: state.createAi,
    recentRoutes,
    mixReady: true,
    mixName: summary.title,
    mixProfiles: ["active"],
    targetAgentsCount: 1,
    copied: Boolean(draft?.improvedFrom),
  })

  const prepareFollowUpMessage = async (text: string): Promise<RequestMessage | null> => {
    let created: RequestMessage | null = null
    await run(async () => {
      const input = summary.kind === "build" ? { text, revise: true } : { text }
      await request("packdeck.draft.request", { id, ...input })
      const t: Thread | null = await request("packdeck.thread.get", { id })
      if (t) {
        setThread(t)
        created = [...t.messages].reverse().find((m): m is RequestMessage => m.role === "request") ?? null
      }
    }, "Preparing request")
    if (created) {
      const fresh = created as RequestMessage
      if (followUpRequest && (followUpRequest.sha256 !== fresh.sha256 || followUpRequest.revision !== fresh.revision)) {
        setFollowUpPasted("")
      }
      setFollowUpRequest(fresh)
    }
    return created
  }

  const sendFollowUp = async (composing = false) => {
    if (composing || busy || sending || !followUp.trim()) return
    if (followLine.kind !== "ready") return
    const text = followUp.trim()
    // Compare against any request already shown for these words, even after closing its preview.
    const shown = followUpRequest?.ask?.text === text ? followUpRequest : null
    const fresh = await prepareFollowUpMessage(text)
    if (!fresh) return
    if (shown && (fresh.sha256 !== shown.sha256 || fresh.revision !== shown.revision)) {
      setFollowUpRequestOpen(true)
      set({ notice: "The request changed before sending. Review the updated request and send it again." })
      return
    }
    const sendRoute = pickEligibleRoute(fresh.sendable ?? [], state.routes, state.createAi, recentRoutes)
    if (!sendRoute) {
      setFollowUpRequestOpen(true)
      return
    }
    setFollowUpRequestOpen(false)
    setFollowUpPasteOpen(false)
    void actions.send(id, fresh, sendRoute).then((checked) => {
      if (checked) {
        actions.setDraftFollowUp(id, "")
        setFollowUpRequest(null)
      } else {
        setFollowUpRequest(fresh)
      }
    })
  }

  const toggleFollowUpPreview = () => {
    if (followUpRequestOpen) {
      setFollowUpRequestOpen(false)
      return
    }
    if (!followUp.trim() || followLine.kind === "credential") return
    void prepareFollowUpMessage(followUp.trim()).then((msg) => {
      if (msg) setFollowUpRequestOpen(true)
    })
  }

  const copyFollowUp = async () => {
    if (!followUp.trim() || followLine.kind === "credential") return
    const text = followUp.trim()
    const msg = followUpRequest?.ask?.text === text ? followUpRequest : await prepareFollowUpMessage(text)
    if (!msg) return
    const ok = await copyToClipboard(msg.text)
    setFollowUpCopyFailed(!ok)
    setFollowUpPasteOpen(true)
    if (!ok) setFollowUpRequestOpen(true)
    set({ error: "" })
  }

  const checkFollowUpManual = () => void run(async () => {
    if (!followUpPasted.trim() || !followUpRequest) throw new Error("Paste the AI's reply first.")
    await request("packdeck.draft.validate", {
      id,
      reply: followUpPasted,
      revise: followUpRequest.ask?.revise === true,
      request: followUpRequest.sha256,
      revision: followUpRequest.revision,
      text: followUpRequest.ask?.text,
    })
    actions.setDraftFollowUp(id, "")
    setFollowUpPasteOpen(false)
    setFollowUpCopyFailed(false)
    setFollowUpPasted("")
    setFollowUpRequest(null)
    setFollowUpRequestOpen(false)
  }, "Checking the reply")

  const allFindings = checks ? [...checks.findings, ...checks.aiFindings.map((f) => ({ ...f, source: "ai" as const }))] : []
  const blockerFinding = allFindings.find((f) => f.severity === "blocker" && f.blocking !== false)
  // Only hooks and tool servers stay switched off until explicitly approved in Hooks and approvals.
  const codeFindings = allFindings.filter((f) => f.severity !== "blocker" && (f.rule === "hook" || f.rule === "tool-server"))
  const warningFindings = allFindings.filter((f) => f.severity === "warning" && !codeFindings.includes(f))
  const skippedAgents = (checks?.compatibility?.agents ?? []).filter((a) => a.works === "no")
  const stopped = !sending && (Boolean(lastReply?.partial) || (sent?.checked === false && /cancelled/i.test(sent.text)))
  const importNamed = summary.kind === "import" && importHasKnownName(summary.status, draft?.packId)
  const importShortName = importNamed ? packShortName(draft?.packId, summary.title) : ""
  const replyTitle = summary.kind === "mix"
    ? (draft?.name || summary.title.replace(/^Mix:\s*/i, "") || "New profile")
    : summary.kind === "import"
      ? (importShortName || summary.title || KIND_LABEL.import)
      : (preview?.name || summary.title || KIND_LABEL[summary.kind])
  const promptText = draft?.request
    || (summary.kind === "import"
      ? (importNamed && importShortName ? `Check ${importShortName}` : summary.title || KIND_LABEL.import)
      : summary.title)
    || KIND_LABEL[summary.kind]
  const replySentence = summary.kind === "build"
    ? (preview?.description || "")
    : summary.kind === "import"
      ? `${count(listRows.length, "skill")} from ${draft?.source ?? "source"}.`
      : mixReplySentence(draft?.choices ?? [], draft?.profiles)

  const followActiveRoute = followUpRequest
    ? pickEligibleRoute(followUpRequest.sendable ?? [], state.routes, state.createAi, recentRoutes)
    : followLine.kind === "ready"
      ? followLine.route
      : null

  return (
    <div className="mx-auto w-[min(560px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-5 pb-12" data-testid="create-thread">
      <div className="mb-4 flex items-center gap-2">
        <button
          type="button"
          onClick={() => actions.resetCreateSession()}
          data-focus-key="thread-back"
          className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
        >
          <ChevronLeftIcon className="size-[17px]" />
          Create
        </button>

        <div className="ml-auto flex items-center gap-1">
          <DraftsCorner inThread />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="ghost" size="icon" className="size-8 rounded-lg" aria-label="Draft options" data-focus-key="thread-options" />
              }
            >
              <EllipsisIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={MENU}>
              {open && summary.status !== "staging" && summary.status !== "cancelling" ? (
                <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={cancelDraft}>
                  Cancel draft
                </DropdownMenuItem>
              ) : null}
              <DropdownMenuItem className={MENU_ITEM} variant="destructive" disabled={busy} onClick={deleteDraft}>
                Delete draft
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Right-aligned user bubble */}
      <div className="ml-auto w-fit max-w-[80%] rounded-[14px_14px_4px_14px] bg-brand-soft px-3.5 py-[9px] text-sm text-foreground [overflow-wrap:anywhere]">
        {promptText}
      </div>

      {/* While checking a link or folder */}
      {summary.status === "staging" || summary.status === "cancelling" ? (
        <div className="mt-6 flex items-center gap-2.5 text-sm text-foreground">
          <Spinner className="size-4 text-brand" />
          <span className="flex-1">{summary.status === "staging" ? "Checking the files. Nothing runs and nothing is saved yet." : "Stopping…"}</span>
          <Button
            variant="outline"
            size="sm"
            disabled={summary.status === "cancelling"}
            onClick={() => void request("packdeck.draft.cancel", { id }).catch(() => undefined).finally(() => void actions.refreshDrafts())}
          >
            Stop
          </Button>
        </div>
      ) : null}

      {/* While AI is writing */}
      {sending ? (
        <WritingStatus
          sending={sending}
          liveInTab={state.data?.liveReply === "tab"}
          onStop={() => actions.cancelSend(id)}
          onPermission={(option) => actions.answerPermission(id, sending.permission!.number, option)}
        />
      ) : null}

      {/* After pressing Stop */}
      {stopped ? (
        <div className="mt-6 flex flex-col gap-2" data-testid="create-stopped">
          <button
            type="button"
            disabled={!lastReply?.text}
            onClick={() => setShowStoppedText((v) => !v)}
            className="inline-flex items-center gap-1.5 self-start text-sm text-foreground outline-none focus-visible:outline-2 focus-visible:outline-brand disabled:cursor-default"
          >
            <span>Stopped, so it can’t be saved.</span>
            {lastReply?.text ? <ChevronDownIcon className={`size-4 text-muted-foreground transition-transform duration-150 ${showStoppedText ? "rotate-180" : ""}`} /> : null}
          </button>
          {showStoppedText && lastReply?.text ? (
            <div className="max-h-60 overflow-y-auto rounded-xl bg-muted px-4 py-3 text-[13px] leading-[1.6] whitespace-pre-wrap text-foreground">
              {lastReply.text}
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Send error (other than Stop) */}
      {!sending && !stopped && sent?.checked === false ? (
        <StateBox tone="bad" title="Could not check the reply" detail={sent.text} />
      ) : null}

      {/* Waiting for a reply (e.g. CLI-staged draft, failed/stopped retry, or mix picked by hand) */}
      {!sending && open && summary.status === "waiting" ? (
        <div className="mt-6 flex flex-col gap-2">
          {!lastRequest ? (
            <div className="flex flex-wrap items-center gap-2.5 text-sm text-muted-foreground">
              <span className="flex-1">No request has been prepared for this draft yet.</span>
              <Button variant="outline" className={SMALL} disabled={busy} onClick={() => void prepareDraftRequest(summary.kind === "mix" ? { text: promptText } : {})}>
                Show request
              </Button>
            </div>
          ) : (
            <PreparedRequestPanel
              id={id}
              msg={lastRequest}
              words={promptText}
              defaultOpen={Boolean(state.openThreadRequest || (preparedRequest && preparedRequest.sha256 === lastRequest.sha256))}
              primary={!followUpPasteOpen && !(summary.kind === "mix" && chosen.length > 0 && Boolean(checkedSelection))}
              busy={busy}
              sending={Boolean(sending)}
              allowCodeRoutes
              onManualPasteChange={setWaitingPasteOpen}
            />
          )}
        </div>
      ) : null}

      {/* Full-page frameless reply (for builds and imports) */}
      {open && preview && summary.kind !== "mix" && summary.status !== "waiting" && checks ? (
        <section className="mt-6 flex flex-col" data-testid="create-reply">
          <h2 className="text-lg leading-snug font-[650] tracking-[-.01em]">
            <button
              type="button"
              data-testid="open-skill-page"
              onClick={() => openSkillPage([])}
              className="inline-flex items-center gap-1 rounded-md text-left text-foreground outline-none hover:text-brand-foreground focus-visible:outline-2 focus-visible:outline-brand"
            >
              <span>{replyTitle}</span>
              <ChevronRightIcon className="size-[18px] shrink-0 text-muted-foreground" />
            </button>
          </h2>

          {replySentence ? <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{replySentence}</p> : null}

          {summary.kind === "import" && draft?.ignoredLinkPart ? (
            <p className="mt-1.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{ignoredLinkPartNotice(draft.ignoredLinkPart, draft)}</p>
          ) : null}

          <ReplySafetyNotices
            checks={checks}
            blockerFinding={blockerFinding}
            codeFindings={codeFindings}
            skippedAgents={skippedAgents}
            warningFindings={warningFindings}
            busy={busy}
            onReadSafety={() => openSkillPage(["safety-check"])}
            onFixSkipped={summary.kind === "build" ? () => void prepareDraftRequest({ fix: true }) : undefined}
          />

          <DraftModsSection mods={preview?.mods} modWarning={preview?.modWarning} className="mt-4" />

          {/* Improve / Fork diff */}
          {summary.kind === "build" && draft?.improvedFrom && preview?.hash ? (
            <div className="mt-4">
              <DiffCard id={id} hash={preview.hash} onShown={setComparedHash} />
            </div>
          ) : null}

          {/* Long selectable list for Check a pack */}
          {summary.kind === "import" && listRows.length > 0 ? (
            <SelectableList
              ariaLabel="Skills in this pack"
              items={listRows}
              selectedIds={chosen}
              onChange={onChoicesChange}
              disabled={busy}
              searchPlaceholder="Find a skill"
            />
          ) : null}

          {/* At most one filled button on screen: demote while a prepared request or manual paste is open. */}
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            {checks.blocked && summary.kind === "build" ? (
              <Button
                variant={!preparedRequest && !followUpPasteOpen ? "brand" : "outline"}
                className={MEDIUM}
                disabled={busy || !checks.findings.length}
                onClick={() => void prepareDraftRequest({ fix: true })}
              >
                Fix it
              </Button>
            ) : (
              <Button
                variant={!preparedRequest && !followUpPasteOpen ? "brand" : "outline"}
                className={MEDIUM}
                data-focus-key="save-draft"
                disabled={busy || validatingChoices || !canSave || !compared || (summary.kind === "import" && listRows.length > 0 && chosen.length === 0)}
                onClick={save}
              >
                Save to Library
              </Button>
            )}
            {validatingChoices ? <span className="text-[13px] text-muted-foreground">Checking selection…</span> : null}
          </div>
        </section>
      ) : null}

      {/* Unified Mix profile selection: stays mounted across waiting -> ready so the first tick keeps search text. */}
      {open && preview && summary.kind === "mix" && (summary.status !== "waiting" || listRows.length > 0) ? (
        <section className="mt-6 flex flex-col" data-testid={summary.status === "waiting" ? "mix-by-hand" : "create-reply"}>
          <h2 className="text-lg leading-snug font-[650] tracking-[-.01em] text-foreground">{replyTitle}</h2>
          <p className="mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">
            {summary.status === "waiting" ? "Pick skills by hand, or send the request above." : replySentence}
          </p>

          <ReplySafetyNotices
            checks={checks}
            blockerFinding={blockerFinding}
            codeFindings={codeFindings}
            skippedAgents={[]}
            warningFindings={warningFindings}
            busy={busy}
          />

          {listRows.length > 0 ? (
            <SelectableList
              ariaLabel="Skills in this profile"
              items={listRows}
              selectedIds={chosen}
              onChange={onChoicesChange}
              disabled={busy}
              searchPlaceholder="Find a skill"
            />
          ) : null}

          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <Button
              variant={summary.status !== "waiting" && !preparedRequest && !followUpPasteOpen && !waitingPasteOpen && chosen.length > 0 ? "brand" : "outline"}
              className={MEDIUM}
              data-focus-key="save-draft"
              disabled={busy || validatingChoices || !canSave || (listRows.length > 0 && chosen.length === 0)}
              onClick={save}
            >
              Save profile
            </Button>
            {validatingChoices ? <span className="text-[13px] text-muted-foreground">Checking selection…</span> : null}
          </div>
        </section>
      ) : null}

      {/* Prepared fix or review request shown in full before sending */}
      {open && preparedRequest && summary.status !== "waiting" ? (
        <div className="mt-6 border-t border-border pt-4">
          <PreparedRequestPanel
            id={id}
            msg={preparedRequest}
            title={REQUEST_TITLES[preparedRequest.kind] ?? "Prepared request"}
            words=""
            defaultOpen
            primary={!followUpPasteOpen}
            busy={busy}
            sending={Boolean(sending)}
            allowCodeRoutes
            onDismiss={() => setPreparedRequest(null)}
            onSent={() => setPreparedRequest(null)}
            onChecked={() => setPreparedRequest(null)}
          />
        </div>
      ) : null}

      {/* Failed, cancelled, expired, or saved closed-draft states */}
      {summary.status === "failed" ? (
        <div className="mt-6">
          <StateBox
            tone="bad"
            testId="draft-failed"
            title={failedCheckTitle(summary.kind, summary.title)}
            detail={thread?.closed?.text || "The check could not be completed."}
          />
        </div>
      ) : null}

      {summary.status === "cancelled" ? (
        <p className="mt-6 text-sm text-muted-foreground" data-testid="draft-closed-note">
          {thread?.closed?.text && !/^cancelled$/i.test(thread.closed.text.trim())
            ? thread.closed.text
            : "This draft was cancelled. Nothing was saved."}
        </p>
      ) : null}

      {summary.status === "expired" ? (
        <p className="mt-6 text-sm text-muted-foreground" data-testid="draft-closed-note">
          This draft expired before it was saved. Start a new request to check it again.
        </p>
      ) : null}

      {summary.status === "saved" ? (
        <SavedReply saved={saved} text={thread?.closed?.text ?? "Saved to Library."} profiles={profiles} profilesError={profilesError} />
      ) : null}

      {!open ? (
        <div className="mt-4">
          <Button variant="outline" size="sm" disabled={busy} onClick={deleteDraft}>
            Delete draft
          </Button>
        </div>
      ) : null}

      {/* Follow-up box for refining a build or mix */}
      {open && preview && (summary.kind === "build" || summary.kind === "mix") ? (
        <div className="mt-[34px]">
          <span id={followHintId} className="sr-only">Press Enter to send. Press Shift+Enter to add a new line.</span>
          <textarea
            aria-label="Ask for a change, or something new"
            aria-describedby={followHintId}
            placeholder="Ask for a change, or something new"
            value={followUp}
            disabled={busy || Boolean(sending)}
            onChange={(e) => {
              actions.setDraftFollowUp(id, e.target.value)
              setFollowUpRequestOpen(false)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault()
                void sendFollowUp(Boolean((e.nativeEvent as KeyboardEvent).isComposing))
              }
            }}
            className={`${CREATE_BOX} h-[54px] min-h-[54px] max-h-[54px] py-3`}
          />
          <div className="mt-2 flex min-h-8 flex-wrap items-center gap-1 px-0.5 text-[13px] text-muted-foreground" data-testid="follow-up-line">
            {!followUp.trim() ? null : followLine.kind === "credential" ? (
              <span role="alert" className="text-warning-foreground">{followLine.text}</span>
            ) : followLine.kind === "checking" ? (
              <>
                <span>{followLine.text}</span>
                <span className="ml-auto flex items-center gap-1">
                  <button type="button" className={QUIET_LINK} onClick={() => void copyFollowUp()}>Copy the request</button>
                  <button type="button" aria-expanded={followUpRequestOpen} className={QUIET_LINK} onClick={toggleFollowUpPreview}>
                    {followUpRequestOpen ? "Hide request" : "Read request"}
                  </button>
                </span>
              </>
            ) : followLine.kind === "ready" ? (
              <>
                <button
                  type="button"
                  aria-expanded={followUpRequestOpen}
                  data-testid="follow-up-line-toggle"
                  onClick={toggleFollowUpPreview}
                  className="inline-flex items-center gap-1.5 rounded-[7px] py-1 pr-1.5 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
                >
                  <span>{followLine.prefix}</span>
                  <HarnessIcon harness={followLine.route.agent} className="size-4 shrink-0" />
                  <b className="font-medium text-foreground">{followLine.route.label}</b>
                  <ChevronDownIcon className={`size-3.5 transition-transform duration-150 ${followUpRequestOpen ? "rotate-180" : ""}`} />
                </button>
                {followUpRequestOpen && followUpRequest ? (
                  <span className="ml-auto flex items-center gap-1">
                    <button type="button" className={QUIET_LINK} onClick={() => actions.openSettingsPage(null, { focusCreateAi: true })}>Change AI</button>
                    <button type="button" className={QUIET_LINK} onClick={() => void copyFollowUp()}>Copy</button>
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
                  Connect an AI
                </button>
                <span>or</span>
                <button type="button" className={QUIET_LINK} onClick={() => void copyFollowUp()}>
                  Copy the request
                </button>
                <button type="button" aria-expanded={followUpRequestOpen} className={`${QUIET_LINK} ml-auto`} onClick={toggleFollowUpPreview}>
                  {followUpRequestOpen ? "Hide request" : "Read request"}
                </button>
              </>
            )}
          </div>
          {followUpRequestOpen && followUpRequest ? (
            <RequestPreview
              text={followUpRequest.text}
              note={noteForRequest(followUpRequest, followActiveRoute?.agent ?? null)}
              words={followUp}
              omitted={followUpRequest.omitted}
            />
          ) : null}
          {followUpPasteOpen && followUpRequest ? (
            <ManualPasteBox
              value={followUpPasted}
              disabled={busy || Boolean(sending)}
              copyFailed={followUpCopyFailed}
              onChange={setFollowUpPasted}
              onCheck={checkFollowUpManual}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function SavedReply({
  saved,
  text,
  profiles,
  profilesError,
  addOnly = false,
}: {
  saved: { id?: string; name?: string; libraryOnly?: boolean } | null
  text: string
  profiles: Array<{ name: string; members: Array<{ packId: string; skillName?: string; kind?: string }> }>
  profilesError: string
  addOnly?: boolean
}) {
  const { state, set, run, actions } = usePanel()
  const [profile, setProfile] = React.useState(profiles[0]?.name ?? "")
  const [newProfile, setNewProfile] = React.useState(saved?.id ?? "")
  const added = saved?.id ? profiles.find((p) => p.name === profile)?.members.some((m) => isWholePackMember(m as any) && m.packId === saved.id) : false
  return (
    <div className="mt-6 flex flex-col gap-3" aria-label="Saved">
      <div className="text-base font-[650] text-foreground">{text}</div>
      {saved?.libraryOnly ? <p className="text-[13px] text-muted-foreground">This pack is available in the library only.</p> : null}
      {saved?.id && !saved.libraryOnly && profiles.length ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            void run(() => request("packdeck.profile.add", { name: profile, pack: saved.id }), `Adding ${saved.id} to ${profile}`)
          }}
        >
          <NativeSelect size="sm" aria-label="Profile to add to" value={profile} onChange={(e) => setProfile(e.target.value)}>
            {profiles.map((p) => <NativeSelectOption key={p.name} value={p.name}>{p.name}</NativeSelectOption>)}
          </NativeSelect>
          <Button type="submit" variant="outline" className={SMALL} disabled={state.busy || !profile || added}>
            {added ? `In ${profile}` : "Add to profile"}
          </Button>
        </form>
      ) : null}
      {saved?.id && !saved.libraryOnly && !profiles.length && !profilesError ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const name = newProfile.trim()
            if (!name) { set({ error: "Enter a profile name." }); return }
            void run(async () => {
              await request("packdeck.profile.create", { name })
              await request("packdeck.profile.add", { name, pack: saved.id })
              set({
                view: "profiles",
                profileOpen: name,
                selected: name,
                target: name,
                create: false,
                ...(addOnly ? { addOpen: false, addThread: "" } : { thread: "" }),
                reader: null,
              })
            }, `Creating profile ${name}`)
          }}
        >
          <Input aria-label="New profile name" placeholder="Profile name" className="h-8 max-w-48 text-[13px]" value={newProfile} disabled={state.busy} onChange={(e) => setNewProfile(e.target.value)} />
          <Button type="submit" variant="outline" className={SMALL} disabled={state.busy}>Create profile with this pack</Button>
        </form>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {saved?.id ? (
          <Button variant="outline" className={SMALL} onClick={() => { if (addOnly) set({ addOpen: false, addThread: "" }); actions.showPack(saved.id!) }}>
            Show in Library
          </Button>
        ) : saved?.name ? (
          <Button variant="outline" className={SMALL} onClick={() => actions.openProfile(saved.name!)}>
            Open profile
          </Button>
        ) : null}
      </div>
    </div>
  )
}

// Frameless Ask conversation inside Create.
function CreateAskView() {
  const { state, set, run, actions, recentRoutes, installed, packs } = usePanel()
  const { current, text, library, attachment, shown, pasted, refused } = state.ask
  const sending = state.sending.ask
  const [requestOpen, setRequestOpen] = React.useState(false)
  const [manualPasteOpen, setManualPasteOpen] = React.useState(false)
  const [copyFailed, setCopyFailed] = React.useState(false)
  const hintId = React.useId()
  const attachChoices = React.useMemo(() => buildAttachChoices(installed, packs), [installed, packs])

  const line = describeCreateLine({
    text,
    jobOverride: "ask",
    routes: state.routes,
    preferredRoute: state.createAi,
    recentRoutes,
    shareLibrary: library,
    attachment: Boolean(attachment),
  })

  const loadAskRequest = async () => {
    const next = (await request("packdeck.ask.request", {
      conversation: current?.id ?? null,
      text,
      library,
      attachment: attachment || undefined,
    })) as AskRequest
    actions.updateAsk({ shown: next })
    return next
  }

  const reopenFreshRequest = async () => {
    try {
      await loadAskRequest()
      setRequestOpen(true)
    } catch {
      // Keep the error already shown if the fresh request cannot be built.
    }
  }

  const handleEnter = (composing = false) => {
    const decision = createSubmitDecision({
      text,
      jobOverride: "ask",
      routes: state.routes,
      preferredRoute: state.createAi,
      recentRoutes,
      composing,
      busy: state.busy,
      sending: Boolean(sending),
    })
    if (decision.action !== "send") return
    void run(async () => {
      const req = shown ?? (await loadAskRequest())
      setRequestOpen(false)
      setManualPasteOpen(false)
      setCopyFailed(false)
      const sendRoute = pickEligibleRoute(req.sendable ?? [], state.routes, state.createAi, recentRoutes) ?? decision.route
      void actions.sendAsk(sendRoute, { current, shown: req, text, library, attachment }).then((status) => {
        if (status === "stale-preview") void reopenFreshRequest()
      })
    }, "Preparing question")
  }

  const handleCopy = async () => {
    try {
      const req = shown ?? (await loadAskRequest())
      const ok = await copyToClipboard(req.prompt.text)
      setCopyFailed(!ok)
      setManualPasteOpen(true)
      if (!ok) setRequestOpen(true)
      actions.updateAsk({ pasted: "" })
    } catch (error) {
      set({ error: (error as Error)?.message || String(error) })
    }
  }

  const handleCheckPasted = () => void run(async () => {
    if (!pasted.trim()) throw new Error("Paste the AI's reply first.")
    const req = shown ?? (await loadAskRequest())
    const result = await request("packdeck.ask.reply", {
      conversation: current?.id ?? null,
      text,
      library,
      attachment: attachment || undefined,
      request: req.sha256,
      reply: pasted,
    })
    if (result.status === "stale-preview") {
      actions.updateAsk({ shown: null, pasted: "" })
      setManualPasteOpen(false)
      setCopyFailed(false)
      setRequestOpen(false)
      await reopenFreshRequest()
      throw new Error(result.message)
    }
    setManualPasteOpen(false)
    setCopyFailed(false)
    setRequestOpen(false)
    await actions.keepAsk(result)
  }, "Checking the reply")

  const choose = (conversation: string, message: number, suggestion: string, decision: "switch-off" | "keep") => void run(async () => {
    const result = await request("packdeck.ask.suggestion", { conversation, message, suggestion, decision })
    actions.updateAsk({ current: result.conversation, shown: null, pasted: "" })
    return { effects: [...(result.applied?.effects ?? []), ...[result.warning, result.applied?.cleanupWarning].filter(Boolean)], commands: result.applied?.commands ?? [] }
  }, decision === "switch-off" ? "Switching skill off" : "Keeping skill on")

  return (
    <div className="mx-auto w-[min(560px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-5 pb-12" data-testid="create-ask-view">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => {
            actions.updateAsk({ current: null, shown: null, pasted: "" })
            actions.resetCreateSession()
          }}
          className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
        >
          <ChevronLeftIcon className="size-[17px]" />
          Create
        </button>
        <div className="ml-auto flex items-center gap-1.5">
          {current ? (
            <>
              <Button variant="outline" size="sm" disabled={state.busy || Boolean(sending)} onClick={() => void run(async () => {
                await request("packdeck.ask.forget", { id: current.id })
                actions.updateAsk({ shown: null, pasted: "", current: await request("packdeck.ask.get", { id: current.id }) })
                await actions.refreshAsk()
              }, "Forgetting history")}>
                Forget history
              </Button>
              <Button variant="outline" size="sm" aria-label="Delete conversation" disabled={state.busy || Boolean(sending)} onClick={() => void run(async () => {
                await request("packdeck.ask.delete", { id: current.id })
                actions.updateAsk({ current: null, shown: null, pasted: "", text: "", attachment: "" })
                await actions.refreshAsk()
                actions.resetCreateSession()
              }, "Deleting conversation")}>
                <Trash2Icon className="size-4" />
              </Button>
            </>
          ) : null}
          <DraftsCorner inThread />
        </div>
      </div>

      {refused ? <StateBox tone="bad" title="Could not read conversations" detail={refused} /> : null}

      <div aria-label="Conversation" className="flex flex-col gap-5">
        {current?.messages.map((m, i) => (
          <div key={i} className={i < (current.leftOut ?? 0) ? "opacity-60" : ""}>
            {m.role === "you" ? (
              <div className="ml-auto w-fit max-w-[80%] rounded-[14px_14px_4px_14px] bg-brand-soft px-3.5 py-[9px] text-sm text-foreground [overflow-wrap:anywhere]">
                {m.text}
              </div>
            ) : (
              <div className="flex flex-col gap-2 text-sm leading-relaxed text-foreground [overflow-wrap:anywhere]">
                <div className="whitespace-pre-wrap">{m.text}</div>
                {m.suggestions?.map((suggestion) => (
                  <div key={suggestion.id} className="mt-1 flex flex-wrap items-center gap-2">
                    {suggestion.decision ? (
                      <span className="text-[13px] text-muted-foreground">
                        {`${suggestion.name}: ${suggestion.decision === "keep" ? "left as is" : suggestion.decision === "switch-off" ? "switched off" : "check Library"}`}
                      </span>
                    ) : (
                      <>
                        {suggestion.location ? (
                          <Button size="sm" variant="outline" disabled={state.busy || Boolean(sending)} onClick={() => choose(current.id, i, suggestion.id, "switch-off")}>
                            {`Switch off ${suggestion.name} in Codex (${suggestion.location})`}
                          </Button>
                        ) : (
                          <span className="text-[13px] text-muted-foreground">This suggestion no longer names one setting.</span>
                        )}
                        <Button size="sm" variant="ghost" disabled={state.busy || Boolean(sending)} onClick={() => choose(current.id, i, suggestion.id, "keep")}>
                          Keep as is
                        </Button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {sending ? <WritingStatus sending={sending} onStop={() => actions.cancelSend("ask")} /> : null}

      <div className="mt-[34px]">
        <span id={hintId} className="sr-only">Press Enter to send. Press Shift+Enter to add a new line.</span>
        <textarea
          aria-label="Ask a follow-up"
          aria-describedby={hintId}
          placeholder="Ask, or say what to do next"
          value={text}
          disabled={state.busy || Boolean(sending)}
          onChange={(e) => {
            actions.updateAsk({ text: e.target.value, shown: null, pasted: "" })
            setRequestOpen(false)
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault()
              handleEnter(Boolean((e.nativeEvent as KeyboardEvent).isComposing))
            }
          }}
          className={`${CREATE_BOX} h-[54px] min-h-[54px] max-h-[54px] py-3`}
        />
        <div className="mt-2 flex min-h-8 flex-wrap items-center gap-1 px-0.5 text-[13px] text-muted-foreground">
          {line.kind === "empty" ? null : line.kind === "credential" ? (
            <span role="alert" className="text-warning-foreground">{line.text}</span>
          ) : line.kind === "ready" ? (
            <>
              <button
                type="button"
                aria-expanded={requestOpen}
                data-testid="ask-line-toggle"
                onClick={() => {
                  if (requestOpen) { setRequestOpen(false); return }
                  void loadAskRequest().then(() => setRequestOpen(true), (error: unknown) => set({ error: (error as Error)?.message || String(error) }))
                }}
                className="inline-flex items-center gap-1.5 rounded-[7px] py-1 pr-1.5 text-[13px] text-muted-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
              >
                <span>{line.prefix}</span>
                <HarnessIcon harness={line.route.agent} className="size-4 shrink-0" />
                <b className="font-medium text-foreground">{line.route.label}</b>
                <ChevronDownIcon className={`size-3.5 transition-transform duration-150 ${requestOpen ? "rotate-180" : ""}`} />
              </button>
              {requestOpen ? (
                <span className="ml-auto flex items-center gap-1">
                  <button type="button" className={QUIET_LINK} onClick={() => actions.openSettingsPage(null, { focusCreateAi: true })}>Change AI</button>
                  <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>Copy</button>
                </span>
              ) : null}
            </>
          ) : line.kind === "no-ai-typed" ? (
            <>
              <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
                Connect an AI
              </button>
              <span>or</span>
              <button type="button" className={QUIET_LINK} onClick={() => void handleCopy()}>
                Copy the request
              </button>
              <button
                type="button"
                aria-expanded={requestOpen}
                className={`${QUIET_LINK} ml-auto`}
                onClick={() => {
                  if (requestOpen) { setRequestOpen(false); return }
                  void loadAskRequest().then(() => setRequestOpen(true), (error: unknown) => set({ error: (error as Error)?.message || String(error) }))
                }}
              >
                {requestOpen ? "Hide request" : "Read request"}
              </button>
            </>
          ) : (
            <span>{"text" in line ? line.text : ""}</span>
          )}
        </div>
        {requestOpen && shown ? (
          <RequestPreview
            text={shown.prompt.text}
            note={noteForRequest(shown, line.kind === "ready" ? line.route.agent : null)}
            words={text}
            omitted={shown.omitted}
          />
        ) : null}
        {manualPasteOpen ? (
          <ManualPasteBox
            value={pasted}
            disabled={state.busy || Boolean(sending)}
            copyFailed={copyFailed}
            onChange={(val) => actions.updateAsk({ pasted: val })}
            onCheck={handleCheckPasted}
          />
        ) : null}
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
          <label className="inline-flex items-center gap-2">
            <Checkbox
              aria-label="Share my skill list"
              checked={library}
              disabled={state.busy || Boolean(sending)}
              onCheckedChange={(on) => {
                actions.updateAsk({ library: Boolean(on), shown: null, pasted: "" })
                setRequestOpen(false)
              }}
            />
            <span>Share my skill list</span>
          </label>
          <label className="inline-flex items-center gap-2">
            <span>Attach a skill</span>
            <NativeSelect
              aria-label="Attach a skill"
              size="sm"
              className="max-w-[240px]"
              value={attachment}
              disabled={state.busy || Boolean(sending)}
              onChange={(e) => {
                actions.updateAsk({ attachment: e.target.value, shown: null, pasted: "" })
                setRequestOpen(false)
              }}
            >
              <NativeSelectOption value="">None</NativeSelectOption>
              {attachment && !attachChoices.some((item) => item.key === attachment) ? <NativeSelectOption value={attachment}>Unavailable</NativeSelectOption> : null}
              {attachChoices.map((item) => <NativeSelectOption key={item.key} value={item.key}>{`${item.name} (${item.source})`}</NativeSelectOption>)}
            </NativeSelect>
          </label>
        </div>
      </div>
    </div>
  )
}

// Frameless Tidy my skills view inside Create.
function CreateTidyView() {
  const { state, set, run, actions, recentRoutes } = usePanel()
  const shown = state.organizer?.shown ?? null
  const reply = state.organizer?.reply ?? null
  const picked = state.organizer?.picked ?? []
  const sending = state.sending.organizer
  const [requestOpen, setRequestOpen] = React.useState(Boolean(state.openThreadRequest))
  const [manualPasteOpen, setManualPasteOpen] = React.useState(false)
  const [copyFailed, setCopyFailed] = React.useState(false)
  const [pasted, setPasted] = React.useState("")

  React.useEffect(() => {
    if (state.openThreadRequest) setRequestOpen(true)
  }, [state.openThreadRequest])

  const setPicked = (next: TagPick[]) => set((s) => {
    if (!s.organizer?.reply) return {}
    return {
      organizer: { ...s.organizer, picked: next },
      organizerSelections: { ...s.organizerSelections, [organizerBatch(s.organizer.shown)]: { reply: JSON.stringify(s.organizer.reply), picked: next } },
    }
  })

  const stale = (error: unknown) => {
    if (/library changed|batch \d+ does not exist/.test((error as Error)?.message ?? "")) {
      set({ organizer: null })
      setPasted("")
    }
    throw error
  }

  const showPage = (page = 0) => void run(async () => {
    const next: OrganizerRequest = await request("packdeck.organize.request", { page }).catch(stale)
    const savedReply = next.reply ?? null
    set((s) => savedReply ? receivedOrganizerReply(s.organizerSelections, next, savedReply) : { organizer: { shown: next, reply: savedReply, picked: [] } })
    setManualPasteOpen(false)
    setCopyFailed(false)
    setPasted("")
  }, "Reading your skills")

  const route = shown
    ? pickEligibleRoute(shown.sendable ?? [], state.routes, state.createAi, recentRoutes)
    : activeCreateRoute("tidy", state.routes, state.createAi, recentRoutes)

  const tagGroups = React.useMemo(() => {
    if (!reply) return [] as Array<{ tag: string; entries: Array<{ key: string; name: string }> }>
    const map = new Map<string, Array<{ key: string; name: string }>>()
    for (const item of reply.tags) {
      const shortName = item.key.split(":").pop() ?? item.key
      for (const tag of item.add) {
        const list = map.get(tag) ?? []
        list.push({ key: item.key, name: shortName })
        map.set(tag, list)
      }
    }
    return [...map.entries()].map(([tag, entries]) => ({ tag, entries }))
  }, [reply])

  const selectedTagNames = React.useMemo(() => {
    const pickedSet = new Set(picked.map((p) => `${p.key}\0${p.tag}`))
    return tagGroups
      .filter((group) => group.entries.every((e) => pickedSet.has(`${e.key}\0${group.tag}`)))
      .map((group) => group.tag)
  }, [tagGroups, picked])

  const onSelectedTagsChange = (nextTags: string[]) => {
    const nextSet = new Set(nextTags)
    const nextPicked = tagGroups
      .filter((group) => nextSet.has(group.tag))
      .flatMap((group) => group.entries.map((entry) => ({ key: entry.key, tag: group.tag })))
    setPicked(nextPicked)
  }

  const tagRows: SelectableRow[] = tagGroups.map((group) => ({
    id: group.tag,
    label: group.tag,
    detail: group.entries.map((e) => e.name).join(", "),
    tagPill: true,
  }))

  const uniqueTaggedSkills = new Set(reply?.tags.map((t) => t.key) ?? []).size

  const applyTags = () => void run(async () => {
    const byKey = new Map<string, string[]>()
    for (const { key, tag } of picked) byKey.set(key, [...(byKey.get(key) ?? []), tag])
    const result = await request("packdeck.organize.apply", {
      picks: [...byKey].map(([key, add]) => ({ key, add })),
      request: shown!.sha256,
      snapshot: shown!.snapshot,
      page: shown!.page,
    }).catch(stale)
    set({ organizer: null })
    actions.resetCreateSession()
    return { effects: [`Added ${count(picked.length, "tag")} to ${count(byKey.size, "skill")}.`], applied: result.applied }
  }, "Adding tags")

  const copyTidy = async () => {
    if (!shown) return
    const ok = await copyToClipboard(shown.prompt.text)
    setCopyFailed(!ok)
    setManualPasteOpen(true)
    if (!ok) setRequestOpen(true)
    setPasted("")
  }

  const checkPasted = () => void run(async () => {
    if (!pasted.trim() || !shown) throw new Error("Paste the AI's reply first.")
    const checked: OrganizerReply = await request("packdeck.organize.check", { reply: pasted, request: shown.sha256, snapshot: shown.snapshot, page: shown.page }).catch(stale)
    set((s) => s.organizer ? receivedOrganizerReply(s.organizerSelections, s.organizer.shown, checked) : {})
    setManualPasteOpen(false)
    setCopyFailed(false)
    setPasted("")
  }, "Checking the reply")

  const renderGroups = (title: string, items: OrganizerGroup[]) => {
    if (!items.length) return null
    return (
      <div className="mt-4 flex flex-col gap-2">
        <div className="text-[13px] font-semibold text-foreground">{title}</div>
        {items.map((group, idx) => (
          <StateBox key={idx} tone="plain" title={group.why} detail={group.keys.join(", ")} />
        ))}
      </div>
    )
  }

  return (
    <div className="mx-auto w-[min(560px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-5 pb-12" data-testid="create-tidy-view">
      <div className="mb-4 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            set({ organizer: null })
            actions.resetCreateSession()
          }}
          className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
        >
          <ChevronLeftIcon className="size-[17px]" />
          Create
        </button>
        <DraftsCorner inThread />
      </div>

      {sending ? <WritingStatus sending={sending} onStop={() => actions.cancelSend("organizer")} /> : null}

      {shown ? (
        <TidyNotices
          omitted={shown.omitted}
          unaudited={shown.unaudited}
          incompleteRoots={shown.incompleteRoots}
          replyWarning={shown.replyWarning}
        />
      ) : null}

      {shown && shown.pages > 1 ? (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          <span>{`Batch ${shown.page + 1} of ${shown.pages}`}</span>
          <Button size="sm" variant="outline" disabled={state.busy || Boolean(sending) || shown.page === 0} onClick={() => showPage(shown.page - 1)}>Previous batch</Button>
          <Button size="sm" variant="outline" disabled={state.busy || Boolean(sending) || shown.page >= shown.pages - 1} onClick={() => showPage(shown.page + 1)}>Next batch</Button>
        </div>
      ) : null}

      {shown && !reply && !sending ? (
        <div className="mt-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-auto text-lg font-[650] text-foreground">Tidy my skills</h2>
            <button type="button" className={QUIET_LINK} disabled={state.busy} onClick={() => showPage(shown.page)}>
              Read the library again
            </button>
          </div>
          <p className="text-sm text-muted-foreground">
            {shown.skills > 0
              ? `${count(shown.skills, "skill")} ready to check for tags, duplicates and drift. No skill files leave your computer.`
              : "No skill can be sent for tagging right now. The offline audit is still available below."}
          </p>
          {shown.skills > 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
              {route ? (
                <>
                  <Button variant={manualPasteOpen ? "outline" : "brand"} className={MEDIUM} disabled={state.busy} onClick={() => void actions.sendOrganizer(shown.sha256, shown.snapshot, shown.page, route)}>
                    {`Send to ${route.label}`}
                  </Button>
                  <button type="button" className={QUIET_LINK} onClick={() => actions.openSettingsPage(null, { focusCreateAi: true })}>Change AI</button>
                  <button type="button" aria-expanded={requestOpen} className={QUIET_LINK} onClick={() => setRequestOpen((v) => !v)}>
                    {requestOpen ? "Hide request" : "Read request"}
                  </button>
                  <button type="button" className={QUIET_LINK} onClick={() => void copyTidy()}>Copy</button>
                </>
              ) : (
                <>
                  <button type="button" className={`${QUIET_LINK} -ml-2`} onClick={() => actions.openSettingsPage("connections", { focusConnections: true })}>
                    Connect an AI
                  </button>
                  <span>or</span>
                  <button type="button" className={QUIET_LINK} onClick={() => void copyTidy()}>
                    Copy the request
                  </button>
                  <button type="button" aria-expanded={requestOpen} className={`${QUIET_LINK} ml-auto`} onClick={() => setRequestOpen((v) => !v)}>
                    {requestOpen ? "Hide request" : "Read request"}
                  </button>
                </>
              )}
            </div>
          ) : null}
          {requestOpen ? <RequestPreview text={shown.prompt.text} note={noteForRequest(shown, route?.agent)} words="" /> : null}
          {manualPasteOpen ? <ManualPasteBox value={pasted} disabled={state.busy} copyFailed={copyFailed} onChange={setPasted} onCheck={checkPasted} /> : null}
        </div>
      ) : null}

      {shown && reply ? (
        <section className="mt-4 flex flex-col">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="mr-auto text-lg font-[650] tracking-[-.01em] text-foreground">
              {tagGroups.length ? `${count(tagGroups.length, "tag")} for ${count(uniqueTaggedSkills, "skill")}` : "No new tags suggested"}
            </h2>
            <button type="button" className={QUIET_LINK} disabled={state.busy || Boolean(sending)} onClick={() => showPage(shown.page)}>
              Read the library again
            </button>
          </div>
          {tagRows.length > 0 ? (
            <SelectableList
              ariaLabel="Suggested tags"
              items={tagRows}
              selectedIds={selectedTagNames}
              onChange={onSelectedTagsChange}
              disabled={state.busy || Boolean(sending)}
              searchPlaceholder="Find a tag"
            />
          ) : null}
          {tagRows.length > 0 ? (
            <div className="mt-4 flex items-center gap-3">
              <Button variant="brand" className={MEDIUM} data-focus-key="apply-tags" disabled={state.busy || Boolean(sending) || !picked.length} onClick={applyTags}>
                {`Add ${count(selectedTagNames.length, "tag")}`}
              </Button>
            </div>
          ) : null}
          {renderGroups("Duplicates, from the AI", reply.duplicates)}
          {renderGroups("Drift, from the AI", reply.drift)}
        </section>
      ) : null}

      {shown ? (
        <>
          {renderGroups("Duplicates on this computer", shown.audit.duplicates)}
          {renderGroups("Drift on this computer", shown.audit.drift)}
        </>
      ) : null}
    </div>
  )
}

// Separate Add pack dialog opened from Home, Library, or Search or ask ("Add link or folder").
export function AddPackReview() {
  const { state } = usePanel()
  return state.addThread ? <AddPackThread key={state.addThread} id={state.addThread} /> : <AddPackComposer />
}

function AddPackComposer() {
  const { state, set, run } = usePanel()
  const busy = state.busy
  const [source, setSource] = React.useState("")
  const [catalog, setCatalog] = React.useState<{ source: string; entries: Array<{ name: string; description: string; stageable: boolean; refused: string | null }> } | null>(null)
  const parsers = useCodePlugins("source", true)
  const [parser, setParser] = React.useState("")
  const [chosen, setChosen] = React.useState<{ link: string; choice: SourceChoice } | null>(null)
  const unavailable = parser !== "" && !parsers.includes(parser)
  const named = chosen && !unavailable && chosen.link === source.trim() && chosen.choice.plugin.id === parser ? chosen.choice : null

  const stageLink = (link: string, entry?: string, code?: { parser: string; destination: string }) => void run(async () => {
    const started = await request("packdeck.draft.import", { source: link, ...(entry ? { entry } : {}), ...code })
    if (started?.kind === "catalog") { setCatalog(started); return }
    setCatalog(null)
    set({ addThread: started.id })
  }, "Staging link for review")

  const submit = () => {
    const link = source.trim()
    if (!link) { set({ error: "Paste a link or a folder path." }); return }
    if (parser && LOCAL_PATH.test(link)) { set({ error: "A parser reads links only. Choose Packdeck to review a folder." }); return }
    if (unavailable) { set({ error: `${parser} is not available. Choose how to read the link.` }); return }
    if (LOCAL_PATH.test(link)) {
      void run(async () => {
        const draft = await request("packdeck.draft.folder", { path: link })
        set({ addThread: draft.id })
      }, "Staging folder for review")
    } else if (parser) {
      void run(async () => {
        setChosen(null)
        setChosen({ link, choice: await request("packdeck.source.choose", { source: link, parser }) })
      }, "Checking link parser")
    } else {
      stageLink(link)
    }
  }

  return (
    <form aria-label="Add pack" className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); submit() }}>
      <div className="flex flex-col gap-1.5 text-[13px] font-medium">
        <label htmlFor="input-source">Link or folder</label>
        <div className="flex gap-2">
          <Input id="input-source" autoFocus placeholder="GitHub link, archive link or local folder" value={source} disabled={busy} onChange={(e) => setSource(e.target.value)} />
          {window.packdeckPickDirectory ? (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void window.packdeckPickDirectory?.().then((folder) => { if (folder) setSource(folder) }).catch((error) => set({ error: String(error) }))}>
              Browse folder
            </Button>
          ) : null}
        </div>
        <span className="font-normal text-muted-foreground">Packdeck downloads linked files or reads a local folder. Review the checks and choose what to save to your Library.</span>
      </div>
      {parsers.length || parser ? (
        <label className="flex flex-col gap-1.5 text-[13px] font-medium">
          Read the link with
          <NativeSelect size="sm" value={parser} disabled={busy} onChange={(e) => { setParser(e.target.value); setCatalog(null) }}>
            <NativeSelectOption value="">Packdeck</NativeSelectOption>
            {parsers.map((id) => <NativeSelectOption key={id} value={id}>{id}</NativeSelectOption>)}
            {unavailable ? <NativeSelectOption value={parser}>{`${parser} (not available)`}</NativeSelectOption> : null}
          </NativeSelect>
        </label>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" variant="brand" data-focus-key="start-thread" disabled={busy}>
          {parser ? "Show destination" : "Stage for review"}
        </Button>
      </div>
      {named ? <SourceChoicePanel choice={named} busy={busy} onFetch={() => { setChosen(null); stageLink(source.trim(), undefined, { parser: named.plugin.id, destination: named.destination }) }} /> : null}
      {catalog ? (
        <Card size="sm" className="gap-2 px-3.5 py-3">
          <Cap>{`This link lists ${count(catalog.entries.length, "entry")}`}</Cap>
          {catalog.entries.map((entry) => (
            <div key={entry.name} className="flex items-center gap-2 text-[13px]">
              <div className="min-w-0 flex-1"><b>{entry.name}</b><div className="text-muted-foreground">{entry.refused ?? entry.description}</div></div>
              <Button type="button" size="sm" variant="outline" disabled={busy || !entry.stageable} onClick={() => stageLink(catalog.source, entry.name)}>Review</Button>
            </div>
          ))}
        </Card>
      ) : null}
    </form>
  )
}

function AddPackThread({ id }: { id: string }) {
  const { state, set, run, actions, profiles, profilesError, forgetDescriptions } = usePanel()
  const busy = state.busy
  const {
    summary,
    open,
    thread,
    setThread,
    draft,
    checks,
    listRows,
    checkedSelection,
    chosen,
    validatingChoices,
    onChoicesChange,
  } = useDraftThread(id, true)
  const [saved, setSaved] = React.useState<{ id?: string; name?: string; libraryOnly?: boolean } | null>(null)
  const [reviewRequest, setReviewRequest] = React.useState<RequestMessage | null>(null)

  React.useEffect(() => { void actions.loadRoutes() }, [])

  if (!summary) return <Note>This review is gone.</Note>
  const sending = state.sending[id]
  const sent = state.sent[id]
  const canSave = saveAllowed("import", checks, checkedSelection, chosen)
  const findings = checks ? [...checks.findings, ...checks.aiFindings.map((f) => ({ ...f, source: "ai" as const }))] : []
  const commit = draft?.commit ? String(draft.commit).slice(0, 12) : draft?.version ?? (draft?.publicSource ? "" : "local folder, not pinned")

  const prepareReview = (review: "security" | "compatibility") => void run(async () => {
    await request("packdeck.draft.request", { id, review })
    const t: Thread | null = await request("packdeck.thread.get", { id })
    if (t) {
      setThread(t)
      const created = [...t.messages].reverse().find((m): m is RequestMessage => m.role === "request") ?? null
      setReviewRequest(created)
    }
  }, "Preparing request")

  const heading = (importHasKnownName(summary.status, draft?.packId)
    ? packShortName(draft?.packId, summary.title)
    : summary.title) || "Review"
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{heading}</h2>
          <div className="text-xs text-muted-foreground">{statusLine(summary)}</div>
        </div>
        {open && summary.status !== "staging" && summary.status !== "cancelling" ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => request("packdeck.draft.cancel", { id }), "Cancelling draft")}>
            <XIcon data-icon="inline-start" />Cancel draft
          </Button>
        ) : null}
        <Button variant="outline" size="sm" aria-label="Delete thread" disabled={busy} onClick={() => void run(async () => { await request("packdeck.thread.delete", { id }); set({ addThread: "" }) }, "Deleting review")}>
          <Trash2Icon data-icon="inline-start" />Delete
        </Button>
      </div>

      {summary.status === "staging" || summary.status === "cancelling" ? (
        <div className="flex items-center gap-2.5 text-[13px]">
          <Spinner className="size-4" />
          <span className="flex-1">{summary.status === "staging" ? "Downloading and checking the files. Nothing runs and nothing is saved yet." : "Stopping…"}</span>
          <Button variant="outline" size="sm" disabled={summary.status === "cancelling"} onClick={() => void request("packdeck.draft.cancel", { id }).catch(() => undefined).finally(() => void actions.refreshDrafts())}>
            Cancel
          </Button>
        </div>
      ) : null}

      {sending ? (
        <WritingStatus
          sending={sending}
          liveInTab={state.data?.liveReply === "tab"}
          onStop={() => actions.cancelSend(id)}
          onPermission={(option) => actions.answerPermission(id, sending.permission!.number, option)}
        />
      ) : null}

      {!sending && sent?.checked === false ? (
        <StateBox tone="bad" title="Could not check the reply" detail={sent.text} />
      ) : null}

      {checks && open ? (
        <div className="flex flex-col gap-3" aria-label="Review">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={checks.blockers ? "warning" : "success"} className="text-xs">{count(checks.blockers, "blocker")}</Badge>
            <Badge variant="secondary" className="text-xs">{count(checks.warnings, "warning")}</Badge>
            <div className="ml-auto flex items-center gap-1.5">
              <Button variant="outline" size="sm" onClick={() => actions.openDraftFiles(id, heading)}>
                <FileIcon data-icon="inline-start" />Open files
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
                  AI reviews
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className={MENU}>
                  <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => prepareReview("security")}>
                    AI security review
                  </DropdownMenuItem>
                  <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => prepareReview("compatibility")}>
                    AI compatibility review
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>

          <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-[13px]">
            <dt className="text-muted-foreground">Source</dt>
            <dd className="min-w-0">
              <span className="font-mono text-xs break-all">{draft.source}</span>
              {draft.ignoredLinkPart ? <p className="m-0 mt-0.5 [overflow-wrap:anywhere]">{ignoredLinkPartNotice(draft.ignoredLinkPart, draft)}</p> : null}
            </dd>
            <dt className="text-muted-foreground">Pinned version</dt>
            <dd className="font-mono text-xs">{commit || "none"}</dd>
            <dt className="text-muted-foreground">License</dt>
            <dd>
              {draft.license ?? "No license found"}
              {draft.licenseExcerpt ? (
                <details className="mt-1">
                  <summary className="cursor-pointer text-muted-foreground">License text</summary>
                  <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-muted p-2.5 font-mono text-xs whitespace-pre-wrap">{draft.licenseExcerpt}</pre>
                </details>
              ) : null}
            </dd>
          </dl>

          {checks.reach ? (
            <div className="rounded-xl bg-muted px-3.5 py-2.5 text-[13px] text-muted-foreground">
              <CapabilityReach reach={checks.reach} scope="This describes everything scanned in the draft, including items not chosen." />
            </div>
          ) : null}

          <DraftModsSection mods={draft?.mods} modWarning={draft?.modWarning} />

          {findings.length ? (
            <ul aria-label="Findings" className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
              {findings.map((f, i) => (
                <li key={i} className="rounded-lg border border-border px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={f.severity === "blocker" && f.blocking !== false ? "warning" : "secondary"} className="text-xs">
                      {f.severity === "blocker" ? (f.blocking === false ? "Blocker, not chosen" : "Blocker") : "Warning"}
                    </Badge>
                    {f.file ? <span className="font-mono text-xs text-muted-foreground">{f.file}{f.line ? `:${f.line}` : ""}</span> : null}
                    <span className="font-mono text-xs text-muted-foreground">{f.rule}</span>
                    {f.source === "ai" ? <Badge variant="brand" className="text-xs">AI review</Badge> : null}
                  </div>
                  <div className="mt-1">{f.message}</div>
                </li>
              ))}
            </ul>
          ) : null}

          {checks.compatibility?.agents?.length || checks.aiCompatibility?.length ? (
            <div aria-label="Works in" className="flex flex-col gap-2">
              {checks.compatibility?.agents?.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {checks.compatibility.agents.map((a) => (
                    <Badge key={a.agent} variant={a.works === "yes" ? "success" : a.works === "partial" ? "warning" : "secondary"} className="text-xs">
                      {`${a.label}: ${WORKS_LABEL[a.works]}`}
                    </Badge>
                  ))}
                </div>
              ) : null}
              {checks.aiCompatibility?.length ? (
                <ul className="m-0 ml-4 list-disc text-[13px] text-foreground">
                  {checks.aiCompatibility.map((item) => (
                    <li key={item.agent}>{`AI review, ${item.agent}: ${WORKS_LABEL[item.works]}. ${item.notes}`}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {reviewRequest ? (
            <div className="border-t border-border pt-2">
              <PreparedRequestPanel
                id={id}
                msg={reviewRequest}
                title={REQUEST_TITLES[reviewRequest.kind] ?? "AI review"}
                words=""
                defaultOpen
                busy={busy}
                sending={Boolean(sending)}
                allowCodeRoutes
                onDismiss={() => setReviewRequest(null)}
                onSent={() => setReviewRequest(null)}
                onChecked={() => setReviewRequest(null)}
              />
            </div>
          ) : null}

          {listRows.length > 0 ? (
            <SelectableList
              ariaLabel="Choose what to save"
              items={listRows}
              selectedIds={chosen}
              onChange={onChoicesChange}
              disabled={busy}
              searchPlaceholder="Find a skill"
            />
          ) : null}

          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <Button
              variant={reviewRequest ? "outline" : "brand"}
              className={MEDIUM}
              data-focus-key="save-draft"
              disabled={busy || validatingChoices || !canSave || (listRows.length > 0 && chosen.length === 0)}
              onClick={() => void run(async () => {
                const result = await request("packdeck.draft.confirm", { id })
                forgetDescriptions()
                setSaved(result)
                setReviewRequest(null)
              }, "Saving to Library")}
            >
              Save to Library
            </Button>
            <span className="text-[13px] text-muted-foreground">
              {checks.blocked ? "Save stays off while a blocker stands." : validatingChoices ? "Checking selection…" : "Saves to the Library, switched off."}
            </span>
          </div>
        </div>
      ) : null}

      {summary.status === "failed" ? (
        <StateBox
          tone="bad"
          testId="draft-failed"
          title={failedCheckTitle(summary.kind, summary.title)}
          detail={thread?.closed?.text || "The check could not be completed."}
        />
      ) : null}

      {summary.status === "cancelled" ? (
        <Note>
          {thread?.closed?.text && !/^cancelled$/i.test(thread.closed.text.trim())
            ? thread.closed.text
            : "This draft was cancelled. Nothing was saved."}
        </Note>
      ) : null}

      {summary.status === "expired" ? (
        <Note>This draft expired before it was saved. Start a new review to check it again.</Note>
      ) : null}

      {summary.status === "saved" ? (
        <SavedReply saved={saved} text={thread?.closed?.text ?? "Saved to Library."} profiles={profiles} profilesError={profilesError} addOnly />
      ) : null}
    </div>
  )
}
