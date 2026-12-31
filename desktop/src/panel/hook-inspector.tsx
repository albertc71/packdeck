// A hook's panel: whether it runs, exactly what it runs, and a yes for that exact file; then its folded parts, with a
// preview of what sets it off and a test run that keeps the agents out of it.
import * as React from "react"

import {
  BanIcon,
  FolderOpenIcon,
  GlobeIcon,
  LockIcon,
  PlayIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  SquareIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import { hookFailPolicyLabel } from "../../../src/hook-blocking"
import {
  CLAUDE_TOOL_EVENTS,
  evaluateClaudeHookTrigger,
  type ClaudeToolEvent,
  type TriggerStatus,
} from "../../../src/hook-trigger-preview"
import { HookGuardrails } from "./hook-guardrails"
import { hookSyntax } from "./hook-syntax"
import {
  buildHookTestRequest,
  canAddHookToProfile,
  canApproveHook,
  canDenyHook,
  canRunHookTest,
  DIALECT_LABELS,
  entityStateLabel,
  firstToggleableHookHarness,
  formatTimeoutLabel,
  HOOK_TIMEOUT_PRESETS,
  hookCanDirectToggle,
  hookIsOn,
  hookStatusLabel,
  hookTagKey,
  hookTestInputKey,
  hookTitle,
  isAlwaysBlockedHookEnv,
  sharedHookAgents,
  timeoutPresetOptions,
  type HookTestInputState,
} from "./hub-shared"
import { hookLine } from "./library-model"
import {
  findOpenHook,
  request,
  type HookDialect,
  type HookRecord,
  type HookTestPreview,
  type HookTestResult,
  type Profile,
} from "./model"
import { AgentsPart, Approval, CopyButton, DuplicateBox, Facts, holdsMember, Missing, PanelShell, Part, Path, ProfilesPart, ReadText, RunsExactly, Said, SourcePart, StateBox, TagsPart } from "./panel-parts"
import { usePanel } from "./panel-state"
import { PanelSwitch } from "./parts"
import { CapabilityReach, reachNote } from "./reach-card"

function verdictStyle({ kind, blocksAction }: HookTestResult["verdict"]): {
  variant: "success" | "destructive" | "warning" | "brand" | "secondary"
  label: string
} {
  switch (kind) {
    case "allow": return { variant: "success", label: "Allow" }
    case "deny": return blocksAction ? { variant: "destructive", label: "Deny · blocks action" } : { variant: "warning", label: "Deny · does not block" }
    case "ask": return { variant: "warning", label: "Ask" }
    case "rewrite": return { variant: "brand", label: "Rewrite" }
    case "inject": return blocksAction ? { variant: "destructive", label: "Inject · blocks action" } : { variant: "brand", label: "Inject" }
    case "dry-run": return { variant: "secondary", label: "Dry run" }
    case "fail-open": return { variant: "warning", label: "Fail open" }
    case "fail-closed": return blocksAction ? { variant: "destructive", label: "Fail closed · blocks action" } : { variant: "warning", label: "Fail closed · does not block" }
    case "invalid-json": return blocksAction ? { variant: "destructive", label: "Invalid JSON · blocks action" } : { variant: "warning", label: "Invalid JSON · does not block" }
    case "cancelled": return { variant: "secondary", label: "Cancelled" }
  }
}

const sourceColors = {
  key: "text-brand-foreground",
  string: "text-success-foreground",
  literal: "text-warning-foreground",
  comment: "text-muted-foreground",
}

const HookCode = React.memo(function HookCode({ source, path }: { source: string; path: string }) {
  return (
    <pre className="max-h-72 overflow-auto rounded-lg bg-secondary px-3 py-2.5 font-mono text-xs leading-relaxed text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
      {hookSyntax(source, path).map(({ text, tone }, index) => tone === "plain" ? text : <span key={index} className={sourceColors[tone]}>{text}</span>)}
    </pre>
  )
})

export function HookInspector({ hookId }: { hookId: string }) {
  const { state, hooks, profiles, labels, actions, dedupe } = usePanel()
  const hook = state.data ? findOpenHook(hooks, hookId, state.openHook) : state.openHook
  if (!hook) return <Missing name="Hook not found" what="hook" />

  const read = state.hookRead, title = hookTitle(hook)
  const isOn = hookIsOn(hook)
  const notLoaded = hook.states.find((s) => s.status === "not-loaded")
  const library = hook.sourceKind === "library"
  const shared = hook.states.some((s) => sharedHookAgents(hook, s.harness).length > 0)
  const holds = (profile: Profile) => holdsMember(profile, hook.packId, (m) => m.kind === "hook" && (m.memberId === hook.id || (m.packId === hook.packId && m.memberName === hook.name)))
  // Deduplicate leaves a pack's hook out of the plugins Packdeck delivers, drops unapproved still-active copies from
  // them on rebuild, or has it stand by there. It leaves alone two starts of one script by different programs, which
  // this list still counts as one hook, and any copy installed in Antigravity.
  const same = [hook.id, ...(hook.duplicateStatus.hookIds ?? [])]
  const packCopies = hooks.filter((item) => item.storage === "library-part" && same.includes(item.id) && item.duplicateStatus.status === "active-duplicate")
  const antigravityOnly = hook.duplicateStatus.status === "active-duplicate" && hook.duplicateStatus.harnesses?.every((id) => id === "antigravity")
  const fixable = !antigravityOnly && (packCopies.length === 0 || packCopies.some(({ id, approvalStatus, duplicateStatus }) =>
    (approvalStatus === "still-active" && duplicateStatus.harnesses?.some((harness) => harness !== "antigravity" && (!hook.duplicateStatus.harnesses || hook.duplicateStatus.harnesses.includes(harness)))) ||
    dedupe?.omissions.some((left) => left.partId === id && left.harness !== "antigravity" && duplicateStatus.harnesses?.includes(left.harness)) ||
    dedupe?.activeDuplicates.some((pair) => pair.standbyPartId === id && duplicateStatus.harnesses?.includes(pair.harness))))
  const runs = hook.url ? <RunsExactly what="It sends to exactly this address" text={hook.url} />
    : hook.command ? <RunsExactly what="It runs exactly this" text={hook.command} />
    : <Said>Packdeck found no command in this hook. Read the file below to see all of it.</Said>
  return (
    <PanelShell name={title}>
      <Said>{hookLine(hook)}.</Said>
      {library ? <HookApproval hook={hook} activeIn={profiles.filter((profile) => profile.on && holds(profile)).map((profile) => profile.name)}>{runs}</HookApproval> : (
        <StateBox tone={hook.enforced || notLoaded ? "warn" : "plain"} title={hook.enforced ? "Always on" : notLoaded ? "Not loaded" : isOn ? "On" : hookStatusLabel(hook) === "Read-only" ? "Read-only" : "Off"} testId="hook-state"
          detail={hook.enforced ? hook.policyReason ?? "This hook is enforced by system policy and cannot be disabled by Packdeck."
            : notLoaded ? notLoaded.detail ?? "Antigravity did not load any hooks from this file."
            : hook.stashed || hook.quarantined ? "Packdeck moved its files aside. Its switch puts them back."
            : hookCanDirectToggle(hook) ? undefined : hook.states.find((s) => s.detail)?.detail ?? "Packdeck cannot switch this hook."}>
          {hook.enforced || notLoaded ? null : <PanelSwitch size="md" checked={isOn} focusKey="panel-switch" label={`Switch hook ${title}`} disabled={state.busy || !hookCanDirectToggle(hook)} onChange={() => actions.toggleHook(hook.id, !isOn, firstToggleableHookHarness(hook))} />}
        </StateBox>
      )}
      <DuplicateBox duplicate={hook.duplicateStatus} fixable={fixable} />
      {library ? null : runs}
      <AgentsPart note={shared ? `These agents ${hook.stashed || hook.quarantined ? "read this hook from one file when it was switched off" : "read this hook from one file"}. Before a switch here changes another agent, Packdeck checks who reads it now and asks.` : undefined} lines={hook.states.map((s) => {
        const on = s.status === "on" || s.status === "allowed" || s.status === "enforced"
        return {
          harness: s.harness, on, text: [entityStateLabel(s.status), s.detail].filter(Boolean).join(" · "),
          label: `Toggle ${title} for ${labels[s.harness] ?? s.harness}`,
          onToggle: s.canToggle && !library && !hook.enforced && s.status !== "not-loaded" ? () => actions.toggleHook(hook.id, !on, s.harness, { singleAgent: true }) : null,
          ...(library ? { fixed: "Runs with your profiles once you allow it" } : {}),
        }
      })} />
      <ProfilesPart lines={profiles.map((profile) => holds(profile) || !canAddHookToProfile(hook)
        ? { profile, holds: holds(profile) }
        : { profile, holds: false, add: () => actions.addEntityToProfile(profile.name, hook.packId, "hook", hook.id, hook.name), focusKey: `hook-add-profile:${profile.name}` })} />
      <Part id="try" title="Try it"><HookTestRunTab key={hookId} hook={hook} /></Part>
      <Part id="says" title="Read the file">
        <ReadText text={read?.content} error={state.readerError}>{(content) => (
          <>
            <div className="flex items-center justify-between gap-2"><Path>{read!.hook.sourceFile}</Path><CopyButton key={content} text={content} /></div>
            <HookCode path={read!.hook.sourceFile} source={content} />
            {read!.scriptPath && read!.scriptContent !== undefined ? (
              <>
                <div className="mt-2 flex items-center justify-between gap-2"><span>The script it runs: <Path>{read!.scriptPath}</Path></span><CopyButton key={read!.scriptContent} label="Copy script" text={read!.scriptContent} /></div>
                <HookCode path={read!.scriptPath} source={read!.scriptContent} />
              </>
            ) : null}
          </>
        )}</ReadText>
      </Part>
      <Part id="when" title="When it runs">
        <HookCheckTriggerSection hook={hook} />
        <Facts rows={[
          ["Event", hook.rawEvent && hook.rawEvent !== hook.event ? `${hook.event} (${hook.rawEvent})` : hook.event],
          ["For these tools", <Path key="matcher">{hook.matcher || "*"}</Path>],
          ["If it fails", hookFailPolicyLabel(hook)],
          ["Time limit", hook.timeout ? formatTimeoutLabel(hook.timeout * 1000) : null],
          ["Kind", `${hook.kind} · ${hook.storage}`],
        ]} />
      </Part>
      {read?.reach ? <Part id="check" title="Safety check" note={reachNote(read.reach)}><CapabilityReach reach={read.reach} scope="This check reads the hook's settings and any script shown under Read the file." /></Part> : null}
      <TagsPart tagKey={hookTagKey(hook)} />
      <SourcePart packId={hook.packId}>
        <Facts rows={[
          ["File", <Path key="file">{hook.sourceFile}</Path>],
          ["Your yes covers this exact fingerprint (SHA-256)", hook.approvalHash ? <span key="hash" className="grid gap-1.5"><Path testId="hook-approval-hash">{hook.approvalHash}</Path><CopyButton key={hook.approvalHash} label="Copy fingerprint" text={hook.approvalHash} /></span> : null],
          ["Files it covers", hook.files?.length ? <Path key="files">{hook.files.join(", ")}</Path> : null],
          ["Fingerprint of its settings (SHA-256)", <Path key="sha">{hook.sha256}</Path>],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}

function HookApproval({ hook, activeIn, children }: { hook: HookRecord; activeIn: string[]; children: React.ReactNode }) {
  const { state, actions } = usePanel()
  const id = hook.partId ?? hook.id
  return (
    <Approval
      kind="hook" part={hook} activeIn={activeIn} canAllow={canApproveHook(hook, false)} canTakeBack={canDenyHook(hook, false)}
      onAllow={() => { if (canApproveHook(hook, state.busy)) actions.approveHookPart(id, hook.approvalHash!, hookTitle(hook)) }}
      onTakeBack={() => { if (canDenyHook(hook, state.busy)) actions.denyHookPart(id, hookTitle(hook)) }}
    >{children}</Approval>
  )
}

function triggerStatusStyle(status: TriggerStatus): {
  variant: "success" | "destructive" | "warning" | "secondary"
  label: string
} {
  switch (status) {
    case "match": return { variant: "success", label: "Match" }
    case "no-match": return { variant: "destructive", label: "Does not match" }
    case "not-evaluated": return { variant: "warning", label: "Not evaluated" }
    case "incomplete": return { variant: "secondary", label: "Enter a tool name" }
  }
}

function stepStatusStyle(status: TriggerStatus): {
  variant: "success" | "destructive" | "warning" | "secondary"
  label: string
} {
  switch (status) {
    case "match": return { variant: "success", label: "Match" }
    case "no-match": return { variant: "destructive", label: "Mismatch" }
    case "not-evaluated": return { variant: "warning", label: "Not evaluated" }
    case "incomplete": return { variant: "secondary", label: "Waiting" }
  }
}

const SAMPLE_EVENT_LABELS: Record<ClaudeToolEvent, string> = {
  PreToolUse: "PreToolUse · before tool",
  PostToolUse: "PostToolUse · after success",
  PostToolUseFailure: "PostToolUseFailure · after failure",
}

function initialSampleEvent(hook: HookRecord): ClaudeToolEvent {
  const recorded = hook.rawEvent ?? hook.event
  return (CLAUDE_TOOL_EVENTS as readonly string[]).includes(recorded) ? (recorded as ClaudeToolEvent) : "PreToolUse"
}

function HookCheckTriggerSection({ hook }: { hook: HookRecord }) {
  const [sampleEvent, setSampleEvent] = React.useState<ClaudeToolEvent>(() => initialSampleEvent(hook))
  const [sampleTool, setSampleTool] = React.useState("")
  const result = React.useMemo(
    () => evaluateClaudeHookTrigger(hook, sampleEvent, sampleTool),
    [hook, sampleEvent, sampleTool],
  )
  const overall = triggerStatusStyle(result.status)
  const eventStyle = stepStatusStyle(result.eventCheck.status)
  const matcherStyle = stepStatusStyle(result.matcherCheck.status)

  return (
    <section data-testid="hook-check-trigger" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-[13px] font-medium text-foreground">Check trigger</h4>
        <Badge variant="secondary" className="text-xs">Preview only · no script runs</Badge>
      </div>
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-xs">
        <div className="grid gap-2">
          <div className="flex flex-col gap-1">
            <label htmlFor="hook-trigger-event" className="text-[13px] text-muted-foreground">
              Sample event
            </label>
            <NativeSelect
              id="hook-trigger-event"
              size="sm"
              aria-label="Sample event"
              className="w-full"
              value={sampleEvent}
              onChange={(e) => setSampleEvent(e.target.value as ClaudeToolEvent)}
            >
              {CLAUDE_TOOL_EVENTS.map((ev) => (
                <NativeSelectOption key={ev} value={ev}>{SAMPLE_EVENT_LABELS[ev]}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex flex-col gap-1">
            <label htmlFor="hook-trigger-tool" className="text-[13px] text-muted-foreground">
              Tool name
            </label>
            <Input
              id="hook-trigger-tool"
              aria-label="Sample tool name"
              placeholder="e.g. Write"
              className="h-7 font-mono text-xs"
              spellCheck={false}
              value={sampleTool}
              onChange={(e) => setSampleTool(e.target.value)}
            />
          </div>
        </div>

        <div
          data-testid="hook-trigger-result"
          aria-live="polite"
          className={`flex flex-col gap-2 rounded-md border p-2.5 ${
            result.status === "match"
              ? "border-success-border bg-success-soft/50"
              : result.status === "no-match"
                ? "border-destructive/30 bg-destructive/10"
                : result.status === "not-evaluated"
                  ? "border-warning-border bg-warning-soft/50"
                  : "border-border bg-surface"
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge data-testid="hook-trigger-status" variant={overall.variant} className="text-xs">
              {overall.label}
            </Badge>
            <span className="min-w-0 flex-1 font-medium text-foreground [overflow-wrap:anywhere]">{result.summary}</span>
          </div>

          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2">
            <div data-testid="hook-trigger-dialect" className="flex flex-wrap items-start gap-2">
              <span className="w-full text-xs font-medium text-muted-foreground">Dialect</span>
              <Badge variant={result.dialect.supported ? "secondary" : "warning"} className="text-xs">
                {result.dialect.supported ? result.dialect.label : "Not evaluated"}
              </Badge>
              <span className="min-w-0 flex-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{result.dialect.detail}</span>
            </div>

            <div data-testid="hook-trigger-event-check" className="flex flex-wrap items-start gap-2">
              <span className="w-full text-xs font-medium text-muted-foreground">Event</span>
              <Badge variant={eventStyle.variant} className="text-xs">{eventStyle.label}</Badge>
              <span className="min-w-0 flex-1 text-xs text-foreground [overflow-wrap:anywhere]">{result.eventCheck.detail}</span>
            </div>

            <div data-testid="hook-trigger-matcher-check" className="flex flex-wrap items-start gap-2">
              <span className="w-full text-xs font-medium text-muted-foreground">Matcher</span>
              <Badge variant={matcherStyle.variant} className="text-xs">{`${matcherStyle.label} · ${result.matcherKind}`}</Badge>
              <div className="min-w-0 flex-1 text-xs text-foreground [overflow-wrap:anywhere]">
                <span>{result.matcherCheck.detail}</span>
                <div className="mt-0.5 font-mono text-xs text-muted-foreground break-all">{`Recorded: ${result.matcherDisplay}`}</div>
              </div>
            </div>

            {result.conditionsCheck ? (
              <div data-testid="hook-trigger-conditions-check" className="flex flex-wrap items-start gap-2">
                <span className="w-full text-xs font-medium text-muted-foreground">Conditions</span>
                <Badge variant="warning" className="text-xs">Not evaluated</Badge>
                <span className="min-w-0 flex-1 text-xs text-foreground [overflow-wrap:anywhere]">{result.conditionsCheck.detail}</span>
              </div>
            ) : null}
          </div>

          {result.notes.length > 0 ? (
            <ul className="m-0 list-disc space-y-0.5 border-t border-border/60 pt-2 pl-4 text-xs text-muted-foreground">
              {result.notes.map((note, idx) => (
                <li key={idx} className="[overflow-wrap:anywhere]">{note}</li>
              ))}
            </ul>
          ) : null}

          <p data-testid="hook-trigger-disclaimer" className="m-0 border-t border-border/60 pt-2 text-xs text-muted-foreground">
            {result.disclaimer}
          </p>
        </div>
      </div>
    </section>
  )
}

function HookTestRunTab({ hook }: { hook: HookRecord }) {
  const [dialect, setDialect] = React.useState<HookDialect | undefined>(undefined)
  const [event, setEvent] = React.useState<string | undefined>(undefined)
  // null means use the active dialect/event preset returned by preview; non-null tracks user edits without feedback loops.
  const [customStdin, setCustomStdin] = React.useState<string | null>(null)
  const [envOptIn, setEnvOptIn] = React.useState<string[]>([])
  const [cwdMode, setCwdMode] = React.useState<"scratch" | "custom">("scratch")
  const [customCwd, setCustomCwd] = React.useState("")
  const [timeoutSec, setTimeoutSec] = React.useState<number | undefined>(undefined)
  const [allowHttp, setAllowHttp] = React.useState(false)
  const [showKeptEnv, setShowKeptEnv] = React.useState(false)
  const [previewNonce, setPreviewNonce] = React.useState(0)

  const [preview, setPreview] = React.useState<HookTestPreview | null>(null)
  const [previewInputKey, setPreviewInputKey] = React.useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(true)
  const [previewError, setPreviewError] = React.useState("")

  const [running, setRunning] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const [runError, setRunError] = React.useState("")
  const [result, setResult] = React.useState<HookTestResult | null>(null)

  const previewSeq = React.useRef(0)
  const activeRunId = React.useRef<string | null>(null)
  const runCounter = React.useRef(0)

  // Cancel any still-running test when the inspector closes or switches hooks.
  React.useEffect(() => () => {
    if (activeRunId.current) {
      const id = activeRunId.current
      activeRunId.current = null
      void request("packdeck.hook.cancel", { runId: id }).catch(() => undefined)
    }
  }, [])

  const stdinDirty = customStdin !== null
  const displayedStdin = customStdin ?? preview?.stdinJson ?? ""

  const inputState: HookTestInputState = React.useMemo(() => ({
    hookId: hook.id,
    hookSha256: hook.sha256,
    approvalHash: hook.approvalHash,
    dialect: dialect ?? preview?.dialect,
    event: event ?? preview?.event,
    stdinJson: customStdin ?? preview?.stdinJson ?? "",
    envOptIn,
    cwdMode,
    customCwd,
    timeoutSec,
    allowHttp,
  }), [hook.id, hook.sha256, hook.approvalHash, dialect, event, customStdin, preview?.dialect, preview?.event, preview?.stdinJson, envOptIn, cwdMode, customCwd, timeoutSec, allowHttp])

  React.useEffect(() => {
    const seq = ++previewSeq.current
    setPreviewLoading(true)
    setPreviewError("")

    const load = () => {
      const sanitizedOptIn = [...new Set(envOptIn.filter((n) => !isAlwaysBlockedHookEnv(n)))].sort()
      const payload: Record<string, unknown> = {
        id: hook.id,
        ...(dialect !== undefined ? { dialect } : {}),
        ...(event !== undefined ? { event } : {}),
        ...(customStdin !== null ? { stdinJson: customStdin } : {}),
        envOptIn: sanitizedOptIn,
        ...(cwdMode === "custom" && customCwd.trim() ? { cwd: customCwd.trim() } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        allowHttp,
      }
      void request("packdeck.hook.preview", payload).then(
        (next: HookTestPreview) => {
          if (previewSeq.current !== seq) return
          if (timeoutSec !== undefined && timeoutSec * 1000 > next.timeoutMaxMs) {
            setTimeoutSec(undefined)
            return
          }
          const effectiveStdin = customStdin ?? next.stdinJson
          const resolvedKey = hookTestInputKey({
            hookId: hook.id,
            hookSha256: hook.sha256,
            approvalHash: hook.approvalHash,
            dialect: next.dialect,
            event: next.event,
            stdinJson: effectiveStdin,
            envOptIn: sanitizedOptIn,
            cwdMode,
            customCwd,
            timeoutSec,
            allowHttp,
          })
          setPreview(next)
          setPreviewInputKey(resolvedKey)
          setPreviewLoading(false)
          setPreviewError("")
        },
        (err: unknown) => {
          if (previewSeq.current !== seq) return
          setPreviewLoading(false)
          setPreviewError((err as Error)?.message || String(err))
        },
      )
    }

    // Debounce typing in stdin/custom folder slightly; selectors & toggles refresh at once.
    const delayMs = customStdin !== null || (cwdMode === "custom" && customCwd.length > 0) ? 120 : 0
    const timer = delayMs ? window.setTimeout(load, delayMs) : null
    if (!delayMs) load()
    return () => { if (timer !== null) window.clearTimeout(timer) }
  }, [hook.id, hook.sha256, hook.approvalHash, dialect, event, customStdin, envOptIn, cwdMode, customCwd, timeoutSec, allowHttp, previewNonce])

  const gate = { input: inputState, preview, previewInputKey, previewLoading, running }
  const runAllowed = canRunHookTest(gate)

  const runTest = async () => {
    const runId = `hook-test-${Date.now()}-${++runCounter.current}`
    const payload = buildHookTestRequest(gate, runId)
    if (!payload) return
    activeRunId.current = runId
    setRunning(true)
    setStopping(false)
    setRunError("")
    try {
      const answer = await request("packdeck.hook.test", payload) as HookTestResult
      if (activeRunId.current === runId) {
        setResult(answer)
      }
    } catch (err: unknown) {
      if (activeRunId.current === runId) {
        setRunError((err as Error)?.message || String(err))
      }
    } finally {
      if (activeRunId.current === runId) {
        activeRunId.current = null
        setRunning(false)
        setStopping(false)
      }
    }
  }

  const stopTest = () => {
    const id = activeRunId.current
    if (!id || stopping) return
    setStopping(true)
    void request("packdeck.hook.cancel", { runId: id }).catch(() => undefined)
  }

  const toggleOptIn = (name: string) => {
    if (isAlwaysBlockedHookEnv(name)) return
    setEnvOptIn((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]))
  }

  const activeDialect = dialect ?? preview?.dialect ?? "claude"
  const activeEvent = event ?? preview?.event ?? hook.event
  const presets = preview?.availablePresets ?? []
  const currentPreset = presets.find((p) => p.event === activeEvent)
  const alwaysBlockedNames = (preview?.env.stripped ?? []).filter(isAlwaysBlockedHookEnv)
  const serverOptedIn = new Set(preview?.env.optedIn ?? [])
  const optInNames = [...new Set([
    ...(preview?.env.stripped ?? []).filter((name) => !isAlwaysBlockedHookEnv(name)),
    ...(preview?.env.optedIn ?? []),
    ...(previewLoading ? envOptIn.filter((name) => !isAlwaysBlockedHookEnv(name)) : []),
  ])].sort()

  return (
    <div data-testid="hook-test-run-tab" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-surface px-3 py-2 text-xs">
        <div className="flex items-center gap-1.5 text-muted-foreground">
          <ShieldCheckIcon className="size-3.5 shrink-0 text-success-foreground" />
          <span>Preview-first isolated runner. Hooks never auto-run and test runs never edit approvals.json.</span>
        </div>
      </div>

      {previewError ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>{previewError}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-focus-key="hook-preview-refresh"
              disabled={running || previewLoading}
              onClick={() => setPreviewNonce((n) => n + 1)}
            >
              <RotateCcwIcon data-icon="inline-start" />Refresh preview
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {preview && !preview.runnable && preview.refusedReason ? (
        <Alert variant="destructive">
          <BanIcon className="size-4" />
          <AlertDescription className="text-xs">{preview.refusedReason}</AlertDescription>
        </Alert>
      ) : null}

      <section className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <label htmlFor="hook-dialect-select" className="text-[13px] text-muted-foreground">
            Dialect
          </label>
          <NativeSelect
            id="hook-dialect-select"
            size="sm"
            aria-label="Hook dialect"
            value={activeDialect}
            disabled={running}
            onChange={(e) => {
              setDialect(e.target.value as HookDialect)
              setEvent(undefined)
              setCustomStdin(null)
              setTimeoutSec(undefined)
            }}
          >
            {(preview?.availableDialects ?? (Object.keys(DIALECT_LABELS) as HookDialect[])).map((d) => (
              <NativeSelectOption key={d} value={d}>{DIALECT_LABELS[d] ?? d}</NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex flex-col gap-1">
          <label htmlFor="hook-timeout-select" className="text-[13px] text-muted-foreground">
            Timeout
          </label>
          <NativeSelect
            id="hook-timeout-select"
            size="sm"
            aria-label="Timeout seconds"
            value={timeoutSec === undefined ? "" : String(timeoutSec)}
            disabled={running}
            onChange={(e) => setTimeoutSec(e.target.value === "" ? undefined : Number(e.target.value))}
          >
            <NativeSelectOption value="">
              {preview
                ? `${preview.timeoutFromHook ? "Hook" : "Default"} (${formatTimeoutLabel(preview.timeoutBaseMs)})`
                : "Default"}
            </NativeSelectOption>
            {(preview ? timeoutPresetOptions(preview.timeoutMaxMs) : HOOK_TIMEOUT_PRESETS).map((sec) => (
              <NativeSelectOption key={sec} value={String(sec)}>
                {sec === 1 ? "1 second" : `${sec} seconds`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="col-span-2 flex flex-col gap-1">
          <label htmlFor="hook-preset-select" className="text-[13px] text-muted-foreground">
            Event preset
          </label>
          <NativeSelect
            id="hook-preset-select"
            className="max-w-full"
            size="sm"
            aria-label="Event preset"
            value={activeEvent}
            disabled={running || presets.length === 0}
            onChange={(e) => {
              setEvent(e.target.value)
              setCustomStdin(null)
              setTimeoutSec(undefined)
            }}
          >
            {presets.length > 0 && activeEvent && !presets.some((p) => p.event === activeEvent) ? (
              <NativeSelectOption value={activeEvent}>{activeEvent}</NativeSelectOption>
            ) : null}
            {presets.length > 0
              ? presets.map((p) => (
                <NativeSelectOption key={p.event} value={p.event}>{p.label}</NativeSelectOption>
              ))
              : <NativeSelectOption value={activeEvent}>{activeEvent}</NativeSelectOption>}
          </NativeSelect>
        </div>
      </section>

      {currentPreset?.description ? (
        <p className="-mt-2 text-xs text-muted-foreground">{currentPreset.description}</p>
      ) : null}

      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[13px] font-medium text-foreground">Editable stdin JSON</h4>
          <div className="flex items-center gap-1.5">
            {preview ? (
              <Badge variant={preview.stdinValidJson ? "success" : "destructive"} className="text-xs">
                {preview.stdinValidJson ? "Valid JSON" : "Invalid JSON"}
              </Badge>
            ) : null}
            {stdinDirty ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-focus-key="hook-test-reset-preset"
                disabled={running}
                onClick={() => setCustomStdin(null)}
              >
                <RotateCcwIcon data-icon="inline-start" />Reset preset
              </Button>
            ) : null}
          </div>
        </div>
        <Textarea
          aria-label="Stdin JSON payload"
          data-testid="hook-stdin-json"
          rows={6}
          disabled={running}
          value={displayedStdin}
          onChange={(e) => setCustomStdin(e.target.value)}
          className="min-h-28 font-mono text-xs"
          spellCheck={false}
        />
      </section>

      {hook.kind === "command" ? (
        <HookGuardrails hookId={hook.id} hookVersion={`${hook.sha256}:${hook.approvalHash ?? ""}`} input={{ dialect: activeDialect, event: activeEvent, stdinJson: displayedStdin }}
          canSave={Boolean(preview?.runnable && preview.scriptPath && preview.scriptSha256 && !preview.useShell && displayedStdin && !previewLoading && !previewError)}
          unsupported={Boolean(preview && (!preview.runnable || !preview.scriptPath || !preview.scriptSha256 || preview.useShell))}
          testRunning={running} />
      ) : null}

      <section className="flex flex-col gap-2">
        <h4 className="text-[13px] font-medium text-foreground">Working folder</h4>
        <div role="radiogroup" aria-label="Working folder" className="flex flex-wrap gap-2">
          <Button
            type="button"
            role="radio"
            aria-checked={cwdMode === "scratch"}
            variant={cwdMode === "scratch" ? "default" : "outline"}
            size="sm"
            data-focus-key="hook-cwd-scratch"
            disabled={running}
            onClick={() => setCwdMode("scratch")}
          >
            <ShieldCheckIcon data-icon="inline-start" />Scratch folder (isolated)
          </Button>
          <Button
            type="button"
            role="radio"
            aria-checked={cwdMode === "custom"}
            variant={cwdMode === "custom" ? "default" : "outline"}
            size="sm"
            data-focus-key="hook-cwd-custom"
            disabled={running}
            onClick={() => setCwdMode("custom")}
          >
            <FolderOpenIcon data-icon="inline-start" />Custom folder
          </Button>
        </div>
        {cwdMode === "scratch" ? (
          <div className="text-xs text-muted-foreground">
            Runs in a fresh disposable scratch directory (<code className="font-mono">~/.packdeck/tmp/hook-test-*</code>), captures added/modified/deleted files, then deletes the folder.
          </div>
        ) : (
          <div className="flex flex-col gap-1.5">
            <Input
              aria-label="Custom working folder"
              placeholder="/path/to/working/folder"
              value={customCwd}
              disabled={running}
              onChange={(e) => setCustomCwd(e.target.value)}
              className="h-8 font-mono text-xs"
            />
            <Alert variant="warning">
              <TriangleAlertIcon className="size-4" />
              <AlertDescription className="text-xs">
                {preview?.cwdWarning || "Custom folder runs directly in the path above. File writes are NOT rolled back and no scratch file diff is captured."}
              </AlertDescription>
            </Alert>
          </div>
        )}
      </section>

      <section data-testid="hook-env-list" className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-[13px] font-medium text-foreground">Scrubbed environment</h4>
          <div className="flex items-center gap-1.5">
            <Badge variant="secondary" className="font-mono text-xs">
              {preview ? `${preview.env.stripped.length} scrubbed · ${preview.env.kept.length} kept` : "Loading…"}
            </Badge>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setShowKeptEnv((v) => !v)}
            >
              {showKeptEnv ? "Hide kept env" : "Show kept env"}
            </Button>
          </div>
        </div>
        <div className="rounded-lg border bg-card p-2.5 text-xs">
          {optInNames.length > 0 || alwaysBlockedNames.length > 0 ? (
            <div className="flex flex-col gap-2">
              {optInNames.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <div className="text-xs text-muted-foreground">
                    Sensitive host variables scrubbed by default (tick to opt in for this test run only):
                  </div>
                  <div className="flex max-h-28 flex-wrap gap-2 overflow-auto">
                    {optInNames.map((name) => {
                      const opted = previewLoading ? envOptIn.includes(name) : serverOptedIn.has(name)
                      return (
                        <label
                          key={name}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-xs ${
                            opted ? "border-warning-border bg-warning-soft text-warning-foreground" : "border-border bg-muted/40 text-muted-foreground"
                          }`}
                        >
                          <Checkbox
                            checked={opted}
                            aria-label={`Opt in env ${name}`}
                            disabled={running}
                            onCheckedChange={() => toggleOptIn(name)}
                          />
                          <span>{name}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              ) : null}
              {alwaysBlockedNames.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <div className="text-xs text-muted-foreground">
                    Always blocked from hook runs (cannot be opted in):
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {alwaysBlockedNames.map((name) => (
                      <Badge key={name} variant="secondary" className="gap-1 font-mono text-xs text-muted-foreground">
                        <LockIcon className="size-2.5" />
                        <span>{name}</span>
                        <span className="opacity-75">always blocked</span>
                      </Badge>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">No sensitive host variables were found in the current process environment.</div>
          )}

          {showKeptEnv && preview ? (
            <div className="mt-2.5 max-h-36 overflow-auto border-t pt-2">
              <div className="mb-1 text-xs font-medium text-muted-foreground">Variables passed to the hook:</div>
              <div className="flex flex-col gap-1 font-mono text-xs">
                {preview.env.kept.map((entry) => (
                  <div key={entry.name} className="flex items-start gap-2">
                    <span className="shrink-0 font-semibold text-foreground">{entry.name}</span>
                    <Badge variant="outline" className="h-4 shrink-0 px-1 py-0 text-xs">{entry.source}</Badge>
                    <span className="min-w-0 flex-1 break-all text-muted-foreground">{entry.value}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </section>

      {preview ? (
        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[13px] font-medium text-foreground">Pre-flight preview</h4>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-focus-key="hook-preview-refresh"
              disabled={running || previewLoading}
              onClick={() => setPreviewNonce((n) => n + 1)}
            >
              <RotateCcwIcon data-icon="inline-start" />Refresh preview
            </Button>
          </div>
          <div className="flex flex-col gap-2 rounded-lg border bg-card p-3 text-xs">
            {preview.httpRequest ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <GlobeIcon className="size-3.5 text-muted-foreground" />
                  <Badge variant="outline" className="font-mono text-xs">{preview.httpRequest.method}</Badge>
                  <code className="break-all font-mono text-xs">{preview.httpRequest.url}</code>
                  <Badge variant={preview.httpRequest.dryRun ? "secondary" : "warning"} className="ml-auto text-xs">
                    {preview.httpRequest.dryRun ? "Dry-run" : "Live HTTP"}
                  </Badge>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={allowHttp}
                    aria-label="Send live HTTP request"
                    disabled={running}
                    onCheckedChange={(checked) => setAllowHttp(checked === true)}
                  />
                  <span>Send live HTTP request (unchecked stays dry-run)</span>
                </label>
              </>
            ) : (
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <TerminalIcon className="size-3.5" />
                  <span>Resolved command ({preview.useShell ? "shell" : "direct argv"}):</span>
                </div>
                <pre className="rounded bg-muted px-2.5 py-1.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {preview.resolvedCommand ?? preview.argv.join(" ")}
                </pre>
              </div>
            )}

            {preview.expansions.length > 0 ? (
              <div className="text-xs text-muted-foreground">
                Expansions:{" "}
                {preview.expansions.map((ex) => (
                  <code key={ex.variable} className="mr-2 font-mono text-foreground">{ex.variable}={ex.value}</code>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>Timeout:</span>
              <span data-testid="hook-preview-timeout" className="text-foreground">
                {formatTimeoutLabel(preview.timeoutMs)} (
                {preview.timeoutMaxFromAgent ? `${DIALECT_LABELS[preview.dialect]} max ` : "max "}
                {formatTimeoutLabel(preview.timeoutMaxMs)})
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>Preview hash:</span>
              <code data-testid="hook-preview-hash" className="font-mono text-foreground">{preview.previewHash}</code>
            </div>

            {preview.warnings.length > 0 ? (
              <div className="flex flex-col gap-1 rounded border border-warning-border bg-warning-soft px-2.5 py-1.5 text-xs text-warning-foreground">
                {preview.warnings.map((w, i) => (
                  <div key={i} className="flex items-start gap-1.5">
                    <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="flex flex-wrap items-center gap-2 border-t pt-3">
        <Button
          type="button"
          variant="brand"
          size="sm"
          data-focus-key="hook-test-run"
          disabled={!runAllowed}
          onClick={() => void runTest()}
        >
          {running ? <Spinner className="size-3.5" /> : <PlayIcon data-icon="inline-start" />}
          {running ? "Running…" : previewLoading ? "Refreshing preview…" : "Run test"}
        </Button>
        {running ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-focus-key="hook-test-stop"
            disabled={stopping}
            onClick={stopTest}
          >
            <SquareIcon data-icon="inline-start" />
            {stopping ? "Stopping…" : "Stop"}
          </Button>
        ) : null}
      </div>

      {runError ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription className="text-xs">{runError}</AlertDescription>
        </Alert>
      ) : null}

      {result ? (
        <section data-testid="hook-test-result" className="flex flex-col gap-3 rounded-lg border bg-card p-3.5">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="text-[13px] font-medium text-foreground">Test result</h4>
            <Badge
              data-testid="hook-verdict-badge"
              variant={verdictStyle(result.verdict).variant}
              className="text-xs"
            >
              {verdictStyle(result.verdict).label}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              {result.exitCode !== null ? `exit ${result.exitCode}` : result.signal ? `signal ${result.signal}` : result.httpDryRun ? "dry-run" : "done"}
            </Badge>
            <Badge variant="secondary" className="font-mono text-xs">{result.durationMs} ms</Badge>
            {result.httpStatus !== null ? <Badge variant="outline" className="font-mono text-xs">HTTP {result.httpStatus}</Badge> : null}
            {result.timedOut ? <Badge variant="destructive" className="text-xs">Timed out</Badge> : null}
            {result.cancelled ? <Badge variant="warning" className="text-xs">Cancelled</Badge> : null}
            {result.outputLimitExceeded ? <Badge variant="warning" className="text-xs">Output capped</Badge> : null}
          </div>

          {(result.verdict.blockNote || result.verdict.reason || result.verdict.userMessage || result.verdict.agentMessage || result.verdict.parseError) ? (
            <div className="flex flex-col gap-1 rounded bg-surface px-2.5 py-2 text-xs">
              {result.verdict.blockNote ? <p className="font-semibold">{result.verdict.blockNote}</p> : null}
              {result.verdict.reason && result.verdict.reason !== result.verdict.blockNote ? <div><b className="font-semibold">Reason:</b> {result.verdict.reason}</div> : null}
              {result.verdict.userMessage ? <div><b className="font-semibold">User message:</b> {result.verdict.userMessage}</div> : null}
              {result.verdict.agentMessage ? <div><b className="font-semibold">Agent message:</b> {result.verdict.agentMessage}</div> : null}
              {result.verdict.parseError && !result.verdict.blockNote?.includes(result.verdict.parseError) ? <div className="text-destructive-foreground"><b className="font-semibold">Parse error:</b> {result.verdict.parseError}</div> : null}
            </div>
          ) : null}

          <div className="grid grid-cols-1 gap-2.5">
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-medium text-foreground">stdout ({result.stdoutTotalBytes} B{result.stdoutTruncated ? ", truncated" : ""})</span>
                {result.stdout ? (
                  <CopyButton key={result.stdout} text={result.stdout} label="Copy stdout" />
                ) : null}
              </div>
              <pre
                data-testid="hook-stdout"
                className="max-h-44 overflow-auto rounded bg-muted p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {result.stdout || "(empty)"}
              </pre>
            </div>

            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span className="font-medium text-foreground">stderr ({result.stderrTotalBytes} B{result.stderrTruncated ? ", truncated" : ""})</span>
                {result.stderr ? (
                  <CopyButton key={result.stderr} text={result.stderr} label="Copy stderr" />
                ) : null}
              </div>
              <pre
                data-testid="hook-stderr"
                className="max-h-36 overflow-auto rounded bg-muted p-2.5 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
              >
                {result.stderr || "(empty)"}
              </pre>
            </div>
          </div>

          <div data-testid="hook-scratch-diff" className="flex flex-col gap-1.5 border-t pt-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[13px] font-medium text-foreground">Scratch file diff</h4>
              <span className="text-xs text-muted-foreground">{result.scratchDiff.summary}</span>
              {result.cwdMode === "scratch" && result.scratchCleanedUp ? (
                <Badge variant="success" className="ml-auto text-xs">Scratch cleaned up</Badge>
              ) : null}
            </div>
            {result.scratchDiff.available && result.scratchDiff.changes.length > 0 ? (
              <div className="flex flex-col gap-2">
                {result.scratchDiff.changes.map((entry) => (
                  <div key={`${entry.status}:${entry.path}`} className="rounded border bg-surface p-2 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={entry.status === "added" ? "success" : entry.status === "deleted" ? "destructive" : "warning"}
                        className="text-xs"
                      >
                        {entry.status}
                      </Badge>
                      <code className="font-mono text-xs font-semibold">{entry.path}</code>
                      <span className="text-xs text-muted-foreground">
                        {entry.kind}{entry.size !== undefined ? ` · ${entry.size} B` : ""}{entry.binary ? " · binary" : ""}
                      </span>
                    </div>
                    {entry.diff ? (
                      <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-muted p-2 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {entry.diff}
                      </pre>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">
                {result.scratchDiff.available
                  ? "No files were added, modified, or deleted in the scratch folder."
                  : "Scratch diff is only captured in Scratch folder mode."}
              </div>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}
