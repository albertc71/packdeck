// MCP server slide-over Inspector: Overview + SHA-256 hash-bound Approve/Deny, redacted Config preview, and Tags.
// Never executes or probes an MCP server on view.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BanIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  InfoIcon,
  LockIcon,
  PlusIcon,
  ServerIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TagIcon,
  TerminalIcon,
  TriangleAlertIcon,
  XIcon,
} from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"

import {
  ACTIVE_UNKNOWN,
  canAddMcpToProfile,
  canApproveMcp,
  canDenyMcp,
  mcpCanDirectToggle,
  mcpIsOn,
  mcpStatusLabel,
  mcpTagKey,
  nameList,
} from "./hub-shared"
import { secretAdvice } from "./health-details"
import { useInspectorCopy } from "./inspector-copy"
import {
  CONNECTION_NOT_CHECKED_LABEL,
  buildMcpConnectionGuidance,
} from "./mcp-guidance"
import { tagBadgeClass } from "./model"
import { usePanel, type InspectorTab } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"
import { OldCopies } from "./old-copies"
import { CapabilityReach } from "./reach-card"

const MCP_TABS: Array<[InspectorTab, string]> = [
  ["overview", "Overview"],
  ["config", "Config"],
  ["tags", "Tags"],
]

export function McpInspector({ mcpId }: { mcpId: string }) {
  const { state, set, mcpServers, needs, tags, target, labels, actions } = usePanel()
  const [tagDraft, setTagDraft] = React.useState("")
  const { copiedKey, copyText } = useInspectorCopy()
  const [guidanceAgent, setGuidanceAgent] = React.useState<string | null>(
    state.mcpHarness !== "all" ? state.mcpHarness : null,
  )

  const mcp = state.data ? (mcpServers.find((item) => item.id === mcpId) ?? null) : (state.mcpRead?.mcp ?? null)
  const tab: InspectorTab = MCP_TABS.some(([id]) => id === state.inspectorTab) ? state.inspectorTab : "overview"
  const key = mcpTagKey(mcpId)
  const mcpTags = tags[key] ?? []
  const allLibraryTags = React.useMemo(
    () => (tab === "tags" ? [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)) : []),
    [tab, tags],
  )
  const busy = state.busy
  const secret = needs.flatMap((need) => (need.kind === "secret" ? need.servers : [])).find((server) => server.id === mcpId)

  if (!mcp) {
    return (
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-center justify-between gap-2">
          <DialogTitle className="text-base font-semibold">MCP server</DialogTitle>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Close inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
        <div className="text-xs text-muted-foreground">{state.readerError || "MCP server not found."}</div>
      </div>
    )
  }

  const approveAllowed = canApproveMcp(mcp, busy)
  const denyAllowed = canDenyMcp(mcp, busy)
  const addToProfileAllowed = canAddMcpToProfile(mcp, target)
  const canToggle = mcpCanDirectToggle(mcp)
  const on = mcpIsOn(mcp)
  const selectedGuidanceAgent =
    guidanceAgent && mcp.harnesses.includes(guidanceAgent as (typeof mcp.harnesses)[number])
      ? (guidanceAgent as (typeof mcp.harnesses)[number])
      : mcp.harnesses[0] ?? "custom"
  const guidance = buildMcpConnectionGuidance(
    mcp,
    selectedGuidanceAgent,
    state.data ? mcpServers : undefined,
    labels,
  )

  const addTag = () => {
    const clean = tagDraft.trim()
    if (!clean) return
    const next = [...new Set([...mcpTags, clean])]
    setTagDraft("")
    actions.setSkillTags(key, next)
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-col gap-2.5 border-b px-4 py-3.5">
        <div className="flex items-start gap-2.5">
          <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-foreground">
            {mcp.transport === "http" || mcp.transport === "sse" ? <GlobeIcon className="size-4" /> : <ServerIcon className="size-4" />}
          </div>
          <div className="min-w-0 flex-1">
            <DialogTitle className="text-[15px] font-semibold leading-snug [overflow-wrap:anywhere]">{mcp.name}</DialogTitle>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
              <Badge variant="outline" className="h-4 px-1 py-0 text-[10px] uppercase">{mcp.transport}</Badge>
              <span>{mcp.sourceKind === "library" ? `Library pack · ${mcp.packId}` : mcp.relativePath}</span>
            </div>
          </div>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Close inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {MCP_TABS.map(([id, label]) => (
            <Button
              key={id}
              type="button"
              variant={tab === id ? "secondary" : "ghost"}
              size="xs"
              aria-pressed={tab === id}
              data-focus-key={`mcp-tab:${id}`}
              onClick={() => set({ inspectorTab: id })}
              className={tab === id ? "bg-brand-soft font-semibold text-brand-foreground" : "text-muted-foreground"}
            >
              {label}
            </Button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            {addToProfileAllowed && target ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={busy}
                data-focus-key={`mcp-add-profile:${mcp.id}`}
                onClick={() => actions.addEntityToProfile(target.name, mcp.packId, "mcp", mcp.id, mcp.name)}
              >
                <PlusIcon data-icon="inline-start" />Add to {target.name}
              </Button>
            ) : mcp.sourceKind === "library" && mcp.declaredIn ? (
              <Badge variant="secondary" className="text-[10.5px]" title={`Declared inside ${mcp.declaredIn}`}>Embedded</Badge>
            ) : null}
            {mcp.sourceKind === "installed" ? (
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-muted-foreground">{mcpStatusLabel(mcp)}</span>
                <PanelSwitch
                  checked={on}
                  label={`Switch MCP server ${mcp.name}`}
                  disabled={busy || !canToggle}
                  onChange={() => actions.toggleMcp(mcp.id, !on)}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="doc-scroll min-h-0 flex-1 overflow-auto p-4">
        {tab === "overview" ? (
          <div data-testid="mcp-overview" className="flex flex-col gap-4">
            <Alert className="py-2">
              <LockIcon className="size-3.5" />
              <AlertDescription className="text-xs">
                Packdeck never executes or probes an MCP server when you inspect it. Environment and header values are hidden.
              </AlertDescription>
            </Alert>

            {state.mcpRead?.mcp.reach ? <CapabilityReach reach={state.mcpRead.mcp.reach} scope="This check reads the server configuration, not the server or its tools." /> : null}

            {mcp.sourceKind === "library" || mcp.approvalHash || mcp.approvalStatus ? (
              <section data-testid="mcp-approval-panel" className="flex flex-col gap-2">
                <Cap>Hash-bound approval</Cap>
                <div className={`flex flex-col gap-2.5 rounded-lg border p-3 text-xs ${
                  mcp.refused || mcp.approvalStatus === "refused"
                    ? "border-destructive/30 bg-destructive/10"
                    : mcp.approvalStatus === "allowed"
                      ? "border-success-border bg-success-soft/60"
                      : "border-warning-border bg-warning-soft/60"
                }`}>
                  <div className="flex flex-wrap items-center gap-2">
                    {mcp.refused || mcp.approvalStatus === "refused" ? (
                      <Badge variant="destructive">Refused</Badge>
                    ) : mcp.approvalStatus === "allowed" ? (
                      <Badge variant="success" className="gap-1"><ShieldCheckIcon className="size-3" />Approved</Badge>
                    ) : mcp.approvalStatus === "changed" ? (
                      <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Changed · re-approve</Badge>
                    ) : mcp.approvalStatus === "still-active" ? (
                      <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Still active</Badge>
                    ) : (
                      <Badge variant="warning" className="gap-1"><ShieldAlertIcon className="size-3" />Needs approval</Badge>
                    )}
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button
                        type="button"
                        variant="brand"
                        size="xs"
                        data-focus-key="mcp-approve"
                        disabled={!approveAllowed}
                        onClick={() => {
                          if (approveAllowed && mcp.approvalHash) {
                            actions.approveMcpPart(mcp.partId ?? mcp.id, mcp.approvalHash, mcp.name)
                          }
                        }}
                      >
                        <CheckCircle2Icon data-icon="inline-start" />Approve
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="xs"
                        data-focus-key="mcp-deny"
                        disabled={!denyAllowed}
                        onClick={() => actions.denyMcpPart(mcp.partId ?? mcp.id, mcp.name)}
                      >
                        <BanIcon data-icon="inline-start" />Deny
                      </Button>
                    </div>
                  </div>
                  {mcp.refused ? (
                    <div className="text-destructive-foreground">{mcp.refused}</div>
                  ) : null}
                  {mcp.approvalHash ? (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] text-muted-foreground">Bound SHA-256 (exact config and files):</span>
                      <div className="flex items-center gap-1.5">
                        <code
                          data-testid="mcp-approval-hash"
                          className="min-w-0 flex-1 rounded bg-background/80 px-2 py-1 font-mono text-[11px] break-all text-foreground"
                        >
                          {mcp.approvalHash}
                        </code>
                        <Button type="button" variant="outline" size="xs" aria-label="Copy SHA-256 hash" onClick={() => void copyText("hash", mcp.approvalHash!)}>
                          {copiedKey === "hash" ? <CheckIcon /> : <CopyIcon />}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  {mcp.nativePlugins?.length ? (
                    <div className="text-[11px] text-warning-foreground">
                      Also installed as its own plugin ({mcp.nativePlugins.map((n) => `${n.agent}: ${n.pluginId}`).join(", ")}), which runs without this approval.
                    </div>
                  ) : null}
                  {mcp.declaredIn ? (
                    <div className="text-[11px] text-muted-foreground">
                      Declared inside <span className="font-mono">{mcp.declaredIn}</span>. Agents do not start tool servers declared in front matter, so this entry is refused.
                    </div>
                  ) : null}
                  {mcp.sourceKind === "library" && mcp.approvalStatus === "allowed" ? (
                    <div className="text-[11px] text-muted-foreground">
                      {mcp.activeInProfiles?.length
                        ? `Active in generated profile output: ${mcp.activeInProfiles.join(", ")}.`
                        : mcp.profilesUnread
                          ? `Approved. ${ACTIVE_UNKNOWN}`
                          : "Approved, but not present in any generated profile output."}
                    </div>
                  ) : null}
                  {mcp.activeIn?.length ? (
                    <div className="text-[11px] text-warning-foreground">
                      Still active in: {mcp.activeIn.join(", ")}
                    </div>
                  ) : null}
                  {mcp.oldCopies?.length ? <OldCopies what="tool server" places={mcp.oldCopies} /> : null}
                </div>
              </section>
            ) : null}

            {mcp.duplicateStatus.status !== "unique" ? (
              <Alert variant={mcp.duplicateStatus.status === "active-duplicate" ? "destructive" : "default"} className="py-2">
                <TriangleAlertIcon className="size-3.5" />
                <AlertDescription className="text-xs">{mcp.duplicateStatus.detail}</AlertDescription>
              </Alert>
            ) : null}

            {mcp.readOnlyReason ? (
              <Alert className="py-2">
                <LockIcon className="size-3.5" />
                <AlertDescription className="text-xs">Read-only: {mcp.readOnlyReason}</AlertDescription>
              </Alert>
            ) : null}

            <section data-testid="mcp-check-in-agent" className="flex flex-col gap-2">
              <Cap>Check in agent</Cap>
              <div className="flex flex-col gap-3 rounded-lg border bg-surface/50 p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground">Agent</span>
                  {mcp.harnesses.length > 1 ? (
                    <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Select agent for connection guidance">
                      {mcp.harnesses.map((h) => (
                        <Button
                          key={h}
                          type="button"
                          variant={selectedGuidanceAgent === h ? "secondary" : "ghost"}
                          size="xs"
                          aria-pressed={selectedGuidanceAgent === h}
                          data-focus-key={`mcp-guidance-agent:${h}`}
                          onClick={() => setGuidanceAgent(h)}
                          className={selectedGuidanceAgent === h ? "gap-1 bg-brand-soft font-semibold text-brand-foreground" : "gap-1 text-muted-foreground"}
                        >
                          <HarnessIcon harness={h} className="size-3.5" />
                          {labels[h] ?? h}
                        </Button>
                      ))}
                    </div>
                  ) : (
                    <Badge variant="secondary" className="gap-1.5 px-2 py-0.5 text-xs font-normal" data-testid="mcp-guidance-agent-badge">
                      <HarnessIcon harness={selectedGuidanceAgent} className="size-3.5" />
                      {labels[selectedGuidanceAgent] ?? selectedGuidanceAgent}
                    </Badge>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="rounded-md border bg-background/70 px-2.5 py-2" data-testid="mcp-config-scope">
                    <div className="text-[11px] font-medium text-muted-foreground">Config scope</div>
                    <div className="mt-0.5 font-medium text-foreground [overflow-wrap:anywhere]">{guidance.scope.label}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{guidance.scope.detail}</div>
                  </div>
                  <div className="rounded-md border bg-background/70 px-2.5 py-2" data-testid="mcp-config-state">
                    <div className="text-[11px] font-medium text-muted-foreground">Config state</div>
                    <div className="mt-0.5 font-medium text-foreground [overflow-wrap:anywhere]">{guidance.configState.label}</div>
                    <div className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{guidance.configState.detail}</div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-2">
                  <span className="text-[11px] font-medium text-muted-foreground">Live connection</span>
                  <Badge variant="outline" data-testid="mcp-connection-status" className="gap-1 font-medium text-foreground">
                    <InfoIcon className="size-3 text-muted-foreground" />
                    {CONNECTION_NOT_CHECKED_LABEL}
                  </Badge>
                </div>

                {guidance.supported ? (
                  <div className="flex flex-col gap-1.5" data-testid="mcp-guidance-steps">
                    <div className="font-medium text-foreground">{guidance.headline}</div>
                    <ol className="m-0 list-decimal space-y-1 pl-4 leading-snug text-muted-foreground">
                      {guidance.steps.map((step) => (
                        <li key={step}>{step}</li>
                      ))}
                    </ol>
                  </div>
                ) : (
                  <div className="flex items-start gap-2 rounded-md border bg-muted/40 px-2.5 py-2 text-muted-foreground" data-testid="mcp-unsupported-limit">
                    <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
                    <div className="flex flex-col gap-0.5">
                      <div className="font-medium text-foreground">{guidance.headline}</div>
                      <div className="leading-snug">{guidance.steps[0]}</div>
                    </div>
                  </div>
                )}

                <div className="text-[11px] leading-snug text-muted-foreground">{guidance.clientLimitNote}</div>
                {guidance.cliListNote ? (
                  <div data-testid="mcp-cli-list-note" className="text-[11px] leading-snug text-muted-foreground">
                    {guidance.cliListNote}
                  </div>
                ) : null}

                {guidance.sameNameSources.length > 0 ? (
                  <div data-testid="mcp-same-name-sources" className="flex flex-col gap-1.5 border-t pt-2.5">
                    <div className="text-[11px] font-medium text-muted-foreground">
                      Same-name sources ({guidance.sameNameSources.length})
                    </div>
                    <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                      {guidance.sameNameSources.map((other) => (
                        <li key={other.id} className="rounded-md border bg-background/60 px-2.5 py-1.5 text-[11px]">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                              {other.agents.map((h) => labels[h] ?? h).join(", ")} · {other.scopeLabel}
                            </span>
                            <span className="text-muted-foreground">{other.configStateLabel}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-[10.5px] text-muted-foreground [overflow-wrap:anywhere]">
                            {other.relativePath}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                <div data-testid="mcp-transport-guidance" className="flex flex-col gap-1 border-t pt-2.5">
                  <div className="text-[11px] font-medium text-muted-foreground">
                    Transport guidance · <span className="font-mono text-foreground">{guidance.transportGuidance.label}</span>
                  </div>
                  <div className="text-[11px] leading-snug text-muted-foreground">
                    {guidance.transportGuidance.guidance}
                  </div>
                </div>

                <div data-testid="mcp-help-topics" className="flex flex-col gap-1.5 border-t pt-2.5">
                  <div className="flex flex-col gap-0.5">
                    <div className="text-[11px] font-medium text-muted-foreground">Troubleshooting help topics</div>
                    <div className="text-[11px] text-muted-foreground">
                      Help topics only — nothing selected here is checked, saved, or treated as a live status.
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    {guidance.helpTopics.map((topic) => (
                      <details
                        key={topic.id}
                        data-testid={`mcp-help-topic:${topic.id}`}
                        className="rounded-md border bg-background/60"
                      >
                        <summary className="cursor-pointer rounded-md px-2.5 py-1.5 text-[11.5px] font-medium text-foreground select-none hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                          {topic.title}
                        </summary>
                        <div className="flex flex-col gap-1 border-t px-2.5 py-2 text-[11px] leading-snug text-muted-foreground">
                          <div>{topic.summary}</div>
                          <ul className="m-0 list-disc space-y-0.5 pl-4">
                            {topic.steps.map((step) => (
                              <li key={step}>{step}</li>
                            ))}
                          </ul>
                        </div>
                      </details>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <Cap>Endpoint</Cap>
              <div className="rounded-lg border bg-surface/50 p-3 text-xs">
                {mcp.url ? (
                  <div className="flex items-start gap-2">
                    <GlobeIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <code className="min-w-0 flex-1 font-mono text-[11.5px] break-all">{mcp.url}</code>
                  </div>
                ) : (
                  <div className="flex items-start gap-2">
                    <TerminalIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    <code className="min-w-0 flex-1 font-mono text-[11.5px] break-all">
                      {[mcp.command ?? "", ...(mcp.args ?? [])].join(" ").trim() || "(none)"}
                    </code>
                  </div>
                )}
                {mcp.host ? <div className="mt-1.5 text-[11px] text-muted-foreground">Host: <span className="font-mono">{mcp.host}</span></div> : null}
                <div className="mt-1.5 text-[11px] text-muted-foreground">Source: <span className="font-mono break-all">{mcp.sourceFile}</span></div>
                <div className="mt-1 text-[11px] text-muted-foreground">Config SHA-256: <span className="font-mono break-all">{mcp.sha256}</span></div>
              </div>
            </section>

            {(mcp.envKeys?.length || mcp.headerKeys?.length) ? (
              <section className="flex flex-col gap-2">
                <Cap>Environment and headers (redacted)</Cap>
                <div className="rounded-lg border bg-surface/50 p-3 text-xs">
                  {mcp.envKeys?.length ? (
                    <div className="flex flex-col gap-1">
                      <span className="text-[11px] font-medium text-muted-foreground">Environment variables</span>
                      {mcp.envKeys.map((k) => (
                        <div key={k} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                          <span className="truncate">{k}</span>
                          <span className="shrink-0 text-muted-foreground">{mcp.env?.[k] ?? "(value hidden)"}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {mcp.headerKeys?.length ? (
                    <div className={`flex flex-col gap-1 ${mcp.envKeys?.length ? "mt-2.5 border-t pt-2.5" : ""}`}>
                      <span className="text-[11px] font-medium text-muted-foreground">HTTP headers</span>
                      {mcp.headerKeys.map((k) => (
                        <div key={k} className="flex items-center justify-between gap-2 font-mono text-[11px]">
                          <span className="truncate">{k}</span>
                          <span className="shrink-0 text-muted-foreground">{mcp.headers?.[k] ?? "(value hidden)"}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <Cap>Agents</Cap>
              <div className="flex flex-wrap gap-1.5">
                {mcp.harnesses.map((h) => (
                  <Badge key={h} variant="secondary" className="gap-1.5 px-2 py-1 text-xs font-normal">
                    <HarnessIcon harness={h} className="size-3.5" />
                    {labels[h] ?? h}
                  </Badge>
                ))}
              </div>
              {mcp.loadedBy?.length ? (
                <div className="text-[11px] text-muted-foreground">Loaded by: {mcp.loadedBy.join(", ")}</div>
              ) : null}
            </section>

            {mcp.writes ? (
              <section className="flex flex-col gap-2">
                <Cap>Written per agent (redacted)</Cap>
                <div className="flex flex-col gap-2">
                  {Object.entries(mcp.writes).map(([agent, entry]) => (
                    <div key={agent} className="rounded-lg border bg-surface/50 p-2.5 text-xs">
                      <div className="mb-1 font-semibold capitalize">{labels[agent] ?? agent}</div>
                      <pre className="m-0 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-all text-muted-foreground">
                        {JSON.stringify(entry, null, 2)}
                      </pre>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            {mcp.files?.length ? (
              <section className="flex flex-col gap-1.5">
                <Cap>Pack files hashed</Cap>
                <div className="rounded-lg border bg-surface/50 p-2.5 font-mono text-[11px] text-muted-foreground">
                  {mcp.files.map((f) => <div key={f} className="break-all">{f}</div>)}
                </div>
              </section>
            ) : null}
          </div>
        ) : tab === "config" ? (
          <div data-testid="mcp-config" className="flex flex-col gap-2">
            {secret ? (
              <Alert variant="warning" className="mb-1">
                <ShieldAlertIcon />
                <AlertDescription className="[overflow-wrap:anywhere]">{nameList(secret.fields)} {secret.fields.length === 1 ? "is" : "are"} written out in {secret.file}. {secretAdvice(secret.fields.length)}</AlertDescription>
              </Alert>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              <Cap>Redacted config preview</Cap>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void copyText("config", state.mcpRead?.content ?? state.text ?? "")}
              >
                {copiedKey === "config" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
                {copiedKey === "config" ? "Copied" : "Copy"}
              </Button>
            </div>
            <pre className="m-0 overflow-auto rounded-lg border bg-muted/60 p-3 font-mono text-[11.5px] whitespace-pre-wrap break-all text-foreground">
              {state.mcpRead?.content ?? state.text ?? "Loading redacted config…"}
            </pre>
          </div>
        ) : (
          <div data-testid="mcp-tags" className="flex flex-col gap-3">
            <Cap>Tags</Cap>
            <div className="flex flex-wrap gap-1.5">
              {mcpTags.length ? mcpTags.map((t) => (
                <Badge key={t} variant="outline" className={`gap-1 ${tagBadgeClass(t)}`}>
                  <TagIcon className="size-3" />{t}
                  <button
                    type="button"
                    aria-label={`Remove tag ${t}`}
                    className="ml-0.5 hover:text-destructive-foreground"
                    onClick={() => actions.setSkillTags(key, mcpTags.filter((x) => x !== t))}
                  >
                    <XIcon className="size-3" />
                  </button>
                </Badge>
              )) : <span className="text-xs text-muted-foreground">No tags yet.</span>}
            </div>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); addTag() }}>
              <Input
                placeholder="Add a tag…"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                className="h-8 text-xs"
              />
              <Button type="submit" variant="outline" size="sm" disabled={busy || !tagDraft.trim()}>Add</Button>
            </form>
            {allLibraryTags.length ? (
              <div className="flex flex-wrap gap-1">
                {allLibraryTags.filter((t) => !mcpTags.includes(t)).slice(0, 12).map((t) => (
                  <Button
                    key={t}
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-6 text-[11px]"
                    onClick={() => actions.setSkillTags(key, [...mcpTags, t])}
                  >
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
