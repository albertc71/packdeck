// Lightweight "Test in terminal" quick-launch dialog for Skills and Agents.
// Lets the user pick any of the 8 Infinitary harness CLIs and workspace directory,
// preview and edit both the pre-filled test prompt and generated CLI command,
// launch their native OS terminal (no embedded PTY, zero credential access),
// or use the one-click Copy command fallback whenever a CLI or terminal is absent.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BotIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  FolderOpenIcon,
  InfoIcon,
  LibraryIcon,
  RotateCcwIcon,
  TerminalIcon,
  TriangleAlertIcon,
} from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"

import {
  buildHarnessArgv,
  formatCopyCommandWithCwd,
  formatShellCommand,
  TERMINAL_HARNESSES,
  type TerminalHarnessId,
  type TerminalLaunchPreview,
  type TerminalLaunchResult,
  type TerminalTestTarget,
} from "../../../src/terminal-command"
import { request } from "./model"
import { usePanel } from "./panel-state"

function targetKey(target: TerminalTestTarget): string {
  return target.kind === "agent"
    ? `agent:${target.id}`
    : `skill:${target.packId}:${target.name}:${target.relativePath ?? ""}:${target.studioKey ?? ""}`
}

function previewInputSignature(parts: {
  targetId: string
  harness: string
  cwd: string
  terminalId: string
  prompt: string
  commandCustomized: boolean
  command: string
}): string {
  return JSON.stringify([
    parts.targetId,
    parts.harness,
    parts.cwd,
    parts.terminalId,
    parts.prompt,
    parts.commandCustomized ? parts.command : null,
  ])
}

export function TerminalLaunchDialog({ target }: { target: TerminalTestTarget }) {
  const { state, set, actions } = usePanel()
  const key = targetKey(target)

  const [preview, setPreview] = React.useState<TerminalLaunchPreview | null>(null)
  const [previewSig, setPreviewSig] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [launching, setLaunching] = React.useState(false)
  const [error, setError] = React.useState("")

  const [harness, setHarness] = React.useState<TerminalHarnessId | "">("")
  const [cwd, setCwd] = React.useState(() => state.lastTerminalCwd)
  const [terminalId, setTerminalId] = React.useState("")
  const [prompt, setPrompt] = React.useState("")
  const [command, setCommand] = React.useState("")
  const [commandCustomized, setCommandCustomized] = React.useState(false)
  const [initialized, setInitialized] = React.useState(false)

  const [copiedWhich, setCopiedWhich] = React.useState<"cmd" | "cwd-cmd" | null>(null)
  const copyTimer = React.useRef<number | null>(null)
  const latestCopy = React.useRef(0)
  const mounted = React.useRef(true)
  const previewSeq = React.useRef(0)

  React.useEffect(() => () => {
    mounted.current = false
    previewSeq.current++
    latestCopy.current++
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])

  // Initial load for this target: engine detects CLIs & native terminals and picks defaults.
  React.useEffect(() => {
    const seq = ++previewSeq.current
    setLoading(true)
    setError("")
    setPreview(null)
    setPreviewSig("")
    setInitialized(false)
    setCommandCustomized(false)
    const initialCwd = state.lastTerminalCwd
    void request("packdeck.terminal.preview", {
      target,
      ...(initialCwd ? { cwd: initialCwd } : {}),
    }).then(
      (result: TerminalLaunchPreview) => {
        if (!mounted.current || seq !== previewSeq.current) return
        const nextTermId = result.terminal?.id ?? ""
        setPreview(result)
        setHarness(result.harness.id)
        setCwd(result.cwd)
        setTerminalId(nextTermId)
        setPrompt(result.prompt)
        setCommand(result.command)
        setCommandCustomized(false)
        setPreviewSig(previewInputSignature({
          targetId: key,
          harness: result.harness.id,
          cwd: result.cwd,
          terminalId: nextTermId,
          prompt: result.prompt,
          commandCustomized: false,
          command: result.command,
        }))
        setInitialized(true)
        setLoading(false)
      },
      (err: unknown) => {
        if (!mounted.current || seq !== previewSeq.current) return
        setError((err as Error)?.message || String(err))
        setLoading(false)
      },
    )
    // Scoped to `key` so changing target re-initializes defaults without re-running on state edits.
  }, [key])

  const currentSig = previewInputSignature({
    targetId: key,
    harness,
    cwd,
    terminalId,
    prompt,
    commandCustomized,
    command,
  })

  // Refresh authoritative preview & hash whenever the user changes harness, workspace, terminal, prompt, or command.
  React.useEffect(() => {
    if (!initialized || !harness || currentSig === previewSig) return
    const timer = window.setTimeout(() => {
      const seq = ++previewSeq.current
      setLoading(true)
      setError("")
      void request("packdeck.terminal.preview", {
        target,
        harness,
        cwd,
        prompt,
        ...(commandCustomized ? { command } : {}),
        ...(terminalId ? { terminalId } : {}),
      }).then(
        (result: TerminalLaunchPreview) => {
          if (!mounted.current || seq !== previewSeq.current) return
          setPreview(result)
          if (!commandCustomized) setCommand(result.command)
          if (result.cwdValid) set({ lastTerminalCwd: result.cwd })
          setPreviewSig(currentSig)
          setLoading(false)
        },
        (err: unknown) => {
          if (!mounted.current || seq !== previewSeq.current) return
          setError((err as Error)?.message || String(err))
          setLoading(false)
        },
      )
    }, 90)
    return () => window.clearTimeout(timer)
  }, [initialized, target, key, harness, cwd, terminalId, prompt, commandCustomized, command, currentSig, previewSig])

  const selectHarness = (nextId: TerminalHarnessId) => {
    setHarness(nextId)
    setCommandCustomized(false)
    setError("")
    if (preview) {
      setCommand(formatShellCommand(buildHarnessArgv(nextId, prompt), preview.platform))
    }
  }

  const updatePrompt = (nextPrompt: string) => {
    setPrompt(nextPrompt)
    if (!commandCustomized && harness && preview) {
      setCommand(formatShellCommand(buildHarnessArgv(harness, nextPrompt), preview.platform))
    }
  }

  const updateCommand = (nextCommand: string) => {
    setCommand(nextCommand)
    setCommandCustomized(true)
  }

  const resetPrompt = () => {
    if (!preview) return
    setPrompt(preview.defaultPrompt)
    if (!commandCustomized && harness) {
      setCommand(formatShellCommand(buildHarnessArgv(harness, preview.defaultPrompt), preview.platform))
    }
  }

  const resetCommand = () => {
    setCommandCustomized(false)
    if (harness && preview) {
      setCommand(formatShellCommand(buildHarnessArgv(harness, prompt), preview.platform))
    }
  }

  const updateCwd = (nextCwd: string) => {
    setCwd(nextCwd)
  }

  const pickDirectory = async () => {
    const picker = window.packdeckPickDirectory
    if (!picker) return
    try {
      const chosen = await picker(cwd || preview?.cwd)
      if (!mounted.current || !chosen) return
      setCwd(chosen)
      set({ lastTerminalCwd: chosen })
    } catch (err) {
      if (!mounted.current) return
      setError((err as Error)?.message || String(err))
    }
  }

  const copyText = async (which: "cmd" | "cwd-cmd", value: string) => {
    if (!value.trim()) return
    const attempt = ++latestCopy.current
    try {
      await navigator.clipboard.writeText(value)
      if (!mounted.current || attempt !== latestCopy.current) return
      setCopiedWhich(which)
      set({ notice: which === "cwd-cmd" ? "Copied workspace + command to clipboard." : "Copied CLI command to clipboard." })
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        if (mounted.current && attempt === latestCopy.current) setCopiedWhich((curr) => (curr === which ? null : curr))
      }, 2000)
    } catch {
      if (!mounted.current || attempt !== latestCopy.current) return
      setError("Couldn’t copy to the clipboard. Select the command text above and copy it manually.")
    }
  }

  const launch = async () => {
    if (!preview || !preview.canLaunch || loading || launching || currentSig !== previewSig) return
    setLaunching(true)
    setError("")
    try {
      const result = await request("packdeck.terminal.launch", {
        target,
        harness: preview.harness.id,
        cwd,
        prompt,
        ...(commandCustomized ? { command } : {}),
        ...(terminalId ? { terminalId } : {}),
        previewHash: preview.previewHash,
      }) as TerminalLaunchResult
      if (!mounted.current) return
      set({
        terminalTarget: null,
        lastTerminalCwd: result.cwd,
        notice: `Launched ${result.binary} in ${result.terminal.label} (${result.cwd}).`,
      })
    } catch (err) {
      if (!mounted.current) return
      setError((err as Error)?.message || String(err))
      setLaunching(false)
    }
  }

  const harnesses = preview?.harnesses ?? TERMINAL_HARNESSES.map((spec) => ({
    id: spec.id,
    binary: spec.binary,
    label: spec.label,
    short: spec.short,
    detected: false,
    binaryPath: null,
  }))
  const activeHarness = harnesses.find((h) => h.id === harness) ?? preview?.harness ?? null
  const previewFresh = Boolean(preview && currentSig === previewSig && !loading)
  const canLaunchNow = Boolean(previewFresh && preview?.canLaunch && !launching)
  const cliAbsent = Boolean(activeHarness && initialized && !activeHarness.detected)
  const noTerminal = Boolean(preview && preview.terminals.length === 0)
  const promoteCopyFallback = cliAbsent || noTerminal
  const detectedCount = harnesses.filter((h) => h.detected).length

  const targetTitle = preview?.target.name ?? (target.kind === "skill" ? target.name : target.id)
  const targetBadge = target.kind === "agent"
    ? (preview?.target.agentKind === "persona" ? "Persona" : "Agent")
    : "Skill"
  const launchButtonLabel = launching
    ? "Launching…"
    : preview?.terminal
      ? `Launch in ${preview.terminal.short}`
      : "Launch in terminal"

  const promptDirty = Boolean(preview && prompt !== preview.defaultPrompt)

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !launching) actions.closeTerminalTest() }}>
      <DialogContent
        aria-label="Test in terminal"
        data-testid="terminal-launch-dialog"
        className="terminal-launch-dialog flex max-h-[90vh] w-full max-w-[640px] flex-col gap-0 overflow-hidden p-0 sm:max-w-[640px]"
      >
        <DialogHeader className="border-b bg-surface px-5 py-3.5 pr-11">
          <div className="flex flex-wrap items-center gap-2">
            <TerminalIcon className="size-4 shrink-0 text-brand-foreground" />
            <DialogTitle className="text-base font-semibold">Test in terminal</DialogTitle>
            <Badge variant="secondary" className="gap-1 text-[11px]">
              {target.kind === "agent" ? <BotIcon className="size-3" /> : <LibraryIcon className="size-3" />}
              {targetBadge}: {targetTitle}
            </Badge>
          </div>
          <DialogDescription className="text-xs">
            Preview and edit the command, then open your native OS terminal. Packdeck embeds no PTY and never reads your CLI credentials.
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto px-5 py-4">
          {!initialized && loading ? (
            <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
              <Spinner />Detecting harness CLIs and native terminals…
            </div>
          ) : !initialized ? (
            <Alert variant="destructive" data-testid="terminal-launch-error">
              <AlertDescription>{error || "Could not prepare a terminal test command for this item."}</AlertDescription>
            </Alert>
          ) : (
            <>
              {error ? (
                <Alert variant="destructive" data-testid="terminal-launch-error">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              ) : null}

              {preview?.harness.id === harness && preview.target.inactiveHint ? (
                <div
                  role="status"
                  data-testid="terminal-inactive-hint"
                  className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground"
                >
                  <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>{preview.target.inactiveHint}</span>
                </div>
              ) : null}

              <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <Label className="text-xs font-semibold">Harness CLI</Label>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {detectedCount} of {harnesses.length} detected
                  </span>
                </div>
                <div
                  role="radiogroup"
                  aria-label="Harness CLI"
                  className="grid grid-cols-4 gap-1.5 max-[560px]:grid-cols-2"
                >
                  {harnesses.map((item) => {
                    const selected = item.id === harness
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-testid={`terminal-harness:${item.id}`}
                        data-detected={item.detected ? "true" : "false"}
                        title={item.detected ? `${item.label} (${item.binaryPath})` : `${item.label} (${item.binary}) — not found`}
                        onClick={() => selectHarness(item.id)}
                        className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors focus-visible:outline-2 focus-visible:outline-brand ${
                          selected
                            ? "border-brand bg-brand-soft font-semibold text-brand-foreground ring-1 ring-brand-border"
                            : item.detected
                              ? "border-border bg-card text-foreground hover:bg-accent/50"
                              : "border-dashed border-border bg-muted/40 text-muted-foreground hover:bg-muted/70"
                        }`}
                      >
                        <HarnessIcon harness={item.id} className="size-3.5 shrink-0" />
                        <span className="min-w-0 flex-1 truncate">
                          {item.short}
                          {item.binary !== item.id ? <span className="ml-1 font-mono text-[10px] opacity-75">{item.binary}</span> : null}
                        </span>
                        <span
                          aria-label={item.detected ? "Detected" : "Not found"}
                          className={`size-2 shrink-0 rounded-full ${item.detected ? "bg-success" : "border border-muted-foreground/50 bg-transparent"}`}
                        />
                      </button>
                    )
                  })}
                </div>

                {activeHarness ? (
                  activeHarness.detected ? (
                    <div data-testid="terminal-cli-status" className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
                      <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
                      <span className="font-medium text-foreground">{activeHarness.label}</span>
                      <code className="rounded bg-muted px-1 py-px font-mono text-[11px]">{activeHarness.binary}</code>
                      <span>detected</span>
                      {activeHarness.binaryPath ? (
                        <span className="truncate font-mono text-[10.5px] opacity-75" title={activeHarness.binaryPath}>
                          · {activeHarness.binaryPath}
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <div
                      role="status"
                      data-testid="terminal-cli-absent-alert"
                      className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground"
                    >
                      <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                      <span>
                        <strong>{activeHarness.label}</strong> (<code className="font-mono">{activeHarness.binary}</code>) was not found on PATH or in standard install folders. Install it to launch directly, or use <strong>Copy command</strong> below.
                      </span>
                    </div>
                  )
                ) : null}
              </section>

              <section className="grid grid-cols-[1fr_auto] gap-3 max-[560px]:grid-cols-1">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="terminal-workspace-input" className="text-xs font-semibold">Workspace directory</Label>
                  <div className="flex items-center gap-1.5">
                    <Input
                      id="terminal-workspace-input"
                      aria-label="Workspace directory"
                      data-testid="terminal-cwd-input"
                      className="h-8 flex-1 font-mono text-xs"
                      value={cwd}
                      placeholder="/path/to/workspace"
                      onChange={(e) => updateCwd(e.target.value)}
                    />
                    {window.packdeckPickDirectory ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="terminal-cwd-browse"
                        onClick={() => void pickDirectory()}
                        className="h-8 shrink-0 gap-1 text-xs"
                      >
                        <FolderOpenIcon className="size-3.5" />Browse…
                      </Button>
                    ) : null}
                  </div>
                  {preview && !preview.cwdValid && preview.cwdError ? (
                    <span role="alert" data-testid="terminal-cwd-error" className="text-[11px] text-destructive">
                      {preview.cwdError}
                    </span>
                  ) : null}
                </div>

                <div className="flex min-w-[170px] flex-col gap-1.5">
                  <Label htmlFor="terminal-app-select" className="text-xs font-semibold">Native terminal</Label>
                  {preview && preview.terminals.length > 1 ? (
                    <NativeSelect
                      id="terminal-app-select"
                      aria-label="Native terminal"
                      data-testid="terminal-app-select"
                      size="sm"
                      value={terminalId}
                      onChange={(e) => setTerminalId(e.target.value)}
                      className="h-8 [&_select]:h-8 [&_select]:text-xs"
                    >
                      {preview.terminals.map((term) => (
                        <NativeSelectOption key={term.id} value={term.id}>{term.short}</NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : (
                    <div
                      data-testid="terminal-app-label"
                      className="flex h-8 items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 text-xs text-foreground"
                    >
                      <TerminalIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">
                        {preview?.terminal ? preview.terminal.short : "None detected"}
                      </span>
                    </div>
                  )}
                </div>
              </section>

              {noTerminal ? (
                <div
                  role="status"
                  data-testid="terminal-none-alert"
                  className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground"
                >
                  <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
                  <span>No native OS terminal was detected. Use <strong>Copy command</strong> below to run it in your terminal.</span>
                </div>
              ) : null}

              <section className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="terminal-prompt-input" className="text-xs font-semibold">Test prompt</Label>
                  {promptDirty ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="terminal-reset-prompt"
                      onClick={resetPrompt}
                      className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground"
                    >
                      <RotateCcwIcon className="size-3" />Reset prompt
                    </Button>
                  ) : null}
                </div>
                <Textarea
                  id="terminal-prompt-input"
                  aria-label="Test prompt"
                  data-testid="terminal-prompt-input"
                  rows={3}
                  className="min-h-[68px] resize-y text-xs leading-relaxed"
                  value={prompt}
                  placeholder="Optional initial prompt (leave empty to open an interactive session)…"
                  onChange={(e) => updatePrompt(e.target.value)}
                />
              </section>

              <section className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Label htmlFor="terminal-command-input" className="text-xs font-semibold">Command preview</Label>
                    <Badge variant={commandCustomized ? "brand" : "secondary"} className="h-4 px-1.5 text-[10px]">
                      {commandCustomized ? "Edited" : "Auto-synced"}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1">
                    {commandCustomized ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="terminal-reset-command"
                        onClick={resetCommand}
                        className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground"
                      >
                        <RotateCcwIcon className="size-3" />Reset command
                      </Button>
                    ) : null}
                    {preview ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        data-testid="terminal-copy-with-cwd"
                        disabled={!command.trim()}
                        onClick={() => void copyText("cwd-cmd", formatCopyCommandWithCwd(command, cwd || preview.cwd, preview.platform))}
                        className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground"
                      >
                        {copiedWhich === "cwd-cmd" ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
                        {copiedWhich === "cwd-cmd" ? "Copied" : "Copy with cd"}
                      </Button>
                    ) : null}
                  </div>
                </div>
                <Textarea
                  id="terminal-command-input"
                  aria-label="CLI command preview"
                  data-testid="terminal-command-input"
                  rows={2}
                  spellCheck={false}
                  className="min-h-[54px] resize-y bg-muted/50 font-mono text-xs leading-relaxed"
                  value={command}
                  onChange={(e) => updateCommand(e.target.value)}
                />
              </section>
            </>
          )}
        </div>

        <DialogFooter className="mx-0 mb-0 items-center justify-between gap-2 rounded-none border-t bg-surface px-5 py-3 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={launching}
            onClick={actions.closeTerminalTest}
          >
            Cancel
          </Button>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant={promoteCopyFallback ? "brand" : "outline"}
              size="sm"
              data-testid="terminal-copy-command"
              disabled={!command.trim()}
              onClick={() => void copyText("cmd", command)}
            >
              {copiedWhich === "cmd" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
              {copiedWhich === "cmd" ? "Copied command" : "Copy command"}
            </Button>
            <Button
              type="button"
              variant={promoteCopyFallback ? "outline" : "brand"}
              size="sm"
              data-testid="terminal-launch-submit"
              disabled={!canLaunchNow}
              title={!canLaunchNow ? (preview?.launchUnavailableReason ?? "Updating command preview…") : `Open ${preview?.terminal?.label ?? "native terminal"}`}
              onClick={() => void launch()}
            >
              {launching ? <Spinner /> : <TerminalIcon data-icon="inline-start" />}
              {launchButtonLabel}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
