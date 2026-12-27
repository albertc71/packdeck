// Read-only view of installed third-party native agent plugins across Claude Code,
// Codex, Grok Build, and Antigravity. Never runs an agent CLI or edits any file.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { InfoIcon, LockIcon, PuzzleIcon, ShieldAlertIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"

import { agentName, oldAgentNames } from "../../../src/harness-registry"
import type { NativePluginAgent, NativePluginRecord, NativePluginReport, NativePluginState } from "../../../src/native-plugins"
import { request } from "./model"
import { usePanel } from "./panel-state"

const AGENT_FILTER_OPTIONS: Array<[NativePluginAgent | "all", string]> = [
  ["all", "All agents"],
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["grok", agentName("grok")],
  ["antigravity", "Antigravity"],
]

const STATE_BADGE: Record<NativePluginState, { label: string; variant: "success" | "secondary" | "warning" }> = {
  on: { label: "On", variant: "success" },
  off: { label: "Off", variant: "secondary" },
  unknown: { label: "Unknown", variant: "warning" },
}

const folderErrorReason = (code: string) => (code === "EACCES" || code === "EPERM" ? `permission denied, ${code}` : code)

function partsSummaryText(plugin: NativePluginRecord): Array<{ label: string; detail: string; kind: "skills" | "hooks" | "agents" | "commands" | "mcp" | "other" }> {
  const out: Array<{ label: string; detail: string; kind: "skills" | "hooks" | "agents" | "commands" | "mcp" | "other" }> = []
  if (plugin.parts.skills.length > 0) {
    out.push({
      label: `${plugin.parts.skills.length} skill${plugin.parts.skills.length === 1 ? "" : "s"}`,
      detail: plugin.parts.skills.join(", "),
      kind: "skills",
    })
  }
  if (plugin.parts.hooks.count > 0) {
    out.push({
      label: `${plugin.parts.hooks.count} hook${plugin.parts.hooks.count === 1 ? "" : "s"}`,
      detail: plugin.parts.hooks.events.length ? plugin.parts.hooks.events.join(", ") : "Hooks folder",
      kind: "hooks",
    })
  }
  if (plugin.parts.agents.length > 0) {
    out.push({
      label: `${plugin.parts.agents.length} agent${plugin.parts.agents.length === 1 ? "" : "s"}`,
      detail: plugin.parts.agents.join(", "),
      kind: "agents",
    })
  }
  if (plugin.parts.commands.length > 0) {
    out.push({
      label: `${plugin.parts.commands.length} command${plugin.parts.commands.length === 1 ? "" : "s"}`,
      detail: plugin.parts.commands.join(", "),
      kind: "commands",
    })
  }
  if (plugin.parts.mcpServers.length > 0) {
    out.push({
      label: `${plugin.parts.mcpServers.length} MCP`,
      detail: plugin.parts.mcpServers.join(", "),
      kind: "mcp",
    })
  }
  for (const extra of plugin.parts.other) {
    out.push({
      label: `${extra.count} ${extra.kind}`,
      detail: `${extra.count} ${extra.kind}`,
      kind: "other",
    })
  }
  return out
}

function PluginCard({ plugin }: { plugin: NativePluginRecord }) {
  const badge = STATE_BADGE[plugin.state]
  const parts = partsSummaryText(plugin)
  const overlapProfiles = [...new Set(plugin.overlaps.map((item) => item.profile))]
  return (
    <Card
      size="sm"
      data-native-plugin={plugin.id}
      className="gap-2.5 px-3.5 py-3"
    >
      <div className="flex flex-wrap items-start gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <HarnessIcon harness={plugin.agent} className="size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-semibold text-foreground">{plugin.name}</span>
              <span className="font-mono text-[11px] text-muted-foreground break-all">{plugin.pluginId}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted-foreground">
              <span>{plugin.agentLabel}</span>
              {plugin.version ? <span className="font-mono text-[11px]">v{plugin.version}</span> : null}
              {plugin.marketplace ? <span>· {plugin.marketplace}</span> : null}
              <span>· {plugin.source}</span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {plugin.packdeckTakeover ? (
            <Badge variant="brand" title={`Taken over by Packdeck pack ${plugin.packdeckPackId ?? ""}`}>
              Takeover
            </Badge>
          ) : plugin.origin === "packdeck-generated" ? (
            <Badge variant="outline" title="Generated and owned by Packdeck">
              Packdeck
            </Badge>
          ) : null}
          <Badge variant={badge.variant} title={plugin.stateDetail}>
            {badge.label}
          </Badge>
        </div>
      </div>

      {plugin.description ? (
        <p className="text-xs leading-relaxed text-muted-foreground">{plugin.description}</p>
      ) : null}

      {parts.length > 0 || (!plugin.unopenedFolders?.length && !plugin.installationUnknown) ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {parts.length > 0 ? (
            parts.map((part) => (
              <Badge
                key={part.kind + ":" + part.label}
                variant={part.kind === "mcp" ? "outline" : "secondary"}
                title={part.kind === "mcp" ? `Server names only (env and secrets are never shown): ${part.detail}` : part.detail}
                className="h-5 px-2 text-[11px] font-normal"
              >
                {part.kind === "mcp" ? `${part.label}: ${part.detail}` : part.label}
              </Badge>
            ))
          ) : (
            <span className="text-[11.5px] text-muted-foreground">No contributed parts detected.</span>
          )}
        </div>
      ) : null}

      {plugin.overlaps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-warning-border bg-warning-soft px-2.5 py-1.5 text-[11.5px] text-warning-foreground">
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          <span className="font-medium">Overlaps Packdeck profile{overlapProfiles.length === 1 ? "" : "s"}:</span>
          {plugin.overlaps.map((item, idx) => (
            <Badge
              key={`${item.profile}:${item.kind}:${item.name}:${idx}`}
              variant="outline"
              className="h-5 border-warning-border bg-background/80 px-1.5 font-mono text-[10.5px] font-normal text-foreground"
            >
              {item.profile}{item.profileOn ? " (on)" : " (off)"} · {item.kind}: {item.name}
            </Badge>
          ))}
        </div>
      ) : null}

      {plugin.warnings.length > 0 ? (
        <div
          role="region"
          aria-label={`Warnings for ${plugin.name}`}
          className="flex flex-col gap-1 rounded-md border border-warning-border bg-warning-soft/60 px-2.5 py-1.5 text-[11.5px] text-warning-foreground"
        >
          {plugin.warnings.map((warning, idx) => (
            <div key={idx} className="flex items-start gap-1.5">
              <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{warning}</span>
            </div>
          ))}
        </div>
      ) : null}

      <details className="text-[11.5px] text-muted-foreground">
        <summary className="cursor-pointer select-none hover:text-foreground">Details</summary>
        <div className="mt-2 flex flex-col gap-1.5 rounded-md border bg-surface px-2.5 py-2">
          <div><span className="font-medium text-foreground">State:</span> {plugin.stateDetail}</div>
          <div>
            <span className="font-medium text-foreground">Path:</span>{" "}
            <span className="font-mono text-[11px] break-all">{plugin.installPath ?? (plugin.installationUnknown ? "Could not check" : "Not recorded on disk")}</span>
          </div>
          {plugin.unopenedFolders?.length ? (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground">Unopened folders:</span>
              <ul className="flex flex-col gap-0.5">
                {plugin.unopenedFolders.map((folder) => (
                  <li key={folder.path} className="[overflow-wrap:anywhere]">
                    <span className="font-mono text-[11px] text-foreground">{folder.path}</span>{" "}
                    <span>{`(${folderErrorReason(folder.code)})`}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {plugin.scopes.length > 1 ? (
            <div>
              <span className="font-medium text-foreground">Scopes:</span>{" "}
              {plugin.scopes.map((s) => `${s.scope}${s.version ? ` (v${s.version})` : ""}`).join(", ")}
            </div>
          ) : null}
          {parts.length > 0 ? (
            <div className="flex flex-col gap-1 pt-1">
              {parts.map((part) => (
                <div key={`detail:${part.kind}:${part.label}`}>
                  <span className="font-medium text-foreground">{part.label}:</span>{" "}
                  <span className="font-mono text-[11px] break-words">{part.detail}</span>
                  {part.kind === "mcp" ? <span className="ml-1 text-muted-foreground">(names only; env/secrets omitted)</span> : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </details>
    </Card>
  )
}

export function ThirdPartyPluginsView({ search, setSearch }: { search: string; setSearch: (value: string) => void }) {
  const { state } = usePanel()
  const [data, setData] = React.useState<NativePluginReport | null>(null)
  const [error, setError] = React.useState("")
  const [loading, setLoading] = React.useState(true)
  const [agentFilter, setAgentFilter] = React.useState<NativePluginAgent | "all">("all")
  const [stateFilter, setStateFilter] = React.useState<NativePluginState | "all">("all")
  const [onlyOverlaps, setOnlyOverlaps] = React.useState(false)
  const [showPackdeck, setShowPackdeck] = React.useState(false)

  React.useEffect(() => {
    let live = true
    setLoading(true)
    request("packdeck.nativePlugins.list").then(
      (res: NativePluginReport) => {
        if (!live) return
        setData(res)
        setError("")
        setLoading(false)
      },
      (err: unknown) => {
        if (!live) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      },
    )
    return () => { live = false }
  }, [state.data])

  const filtered = React.useMemo(() => {
    if (!data) return []
    const q = search.trim().toLowerCase()
    return data.plugins.filter((p) => {
      if (!showPackdeck && p.origin === "packdeck-generated") return false
      if (agentFilter !== "all" && p.agent !== agentFilter) return false
      if (stateFilter !== "all" && p.state !== stateFilter) return false
      if (onlyOverlaps && p.overlaps.length === 0) return false
      if (q) {
        const hay = [
          p.name,
          p.pluginId,
          p.agentLabel,
          ...oldAgentNames([p.agent]),
          p.marketplace ?? "",
          p.description ?? "",
          p.installPath ?? "",
          ...p.parts.skills,
          ...p.parts.agents,
          ...p.parts.commands,
          ...p.parts.mcpServers,
          ...p.parts.hooks.events,
          ...p.overlaps.map((o) => `${o.profile} ${o.name}`),
          ...p.warnings,
          ...(p.unopenedFolders?.map((f) => `${f.folder} ${f.path}`) ?? []),
        ].join(" ").toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [data, search, agentFilter, stateFilter, onlyOverlaps, showPackdeck])

  const clearFilters = () => {
    setAgentFilter("all")
    setStateFilter("all")
    setOnlyOverlaps(false)
    setShowPackdeck(false)
    setSearch("")
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-[18px] py-3">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-surface px-3 py-2">
        <Badge variant="outline" className="gap-1 text-[11px]">
          <LockIcon className="size-3" />
          Read-only
        </Badge>
        <div className="min-w-0 flex-1 text-xs text-muted-foreground">
          {`Lists installed native plugins across Claude Code, Codex, ${agentName("grok")}, and Antigravity.`} Packdeck never runs any agent install command and never shows or returns MCP secret values.
        </div>
      </div>

      {error ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription>{`Could not scan third-party agent plugins: ${error}`}</AlertDescription>
        </Alert>
      ) : null}

      {loading && !data ? (
        <div className="m-auto flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Spinner />Scanning installed agent plugins…
        </div>
      ) : data ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" className="tabular-nums">{data.summary.thirdParty} third-party</Badge>
            <Badge variant="success" className="tabular-nums">{data.summary.on} on</Badge>
            <Badge variant="outline" className="tabular-nums">{data.summary.off} off</Badge>
            {data.summary.unknown > 0 ? <Badge variant="warning" className="tabular-nums">{data.summary.unknown} unknown</Badge> : null}
            {data.summary.overlapping > 0 ? <Badge variant="warning" className="tabular-nums">{data.summary.overlapping} overlapping profiles</Badge> : null}
            {data.summary.warnings > 0 ? <Badge variant="outline" className="tabular-nums text-warning-foreground">{data.summary.warnings} warning{data.summary.warnings === 1 ? "" : "s"}</Badge> : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b pb-2.5">
            <NativeSelect
              aria-label="Filter plugins by agent"
              size="sm"
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value as NativePluginAgent | "all")}
              className="h-8 text-xs"
            >
              {AGENT_FILTER_OPTIONS.map(([id, label]) => (
                <NativeSelectOption key={id} value={id}>{label}</NativeSelectOption>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Filter plugins by state"
              size="sm"
              value={stateFilter}
              onChange={(e) => setStateFilter(e.target.value as NativePluginState | "all")}
              className="h-8 text-xs"
            >
              <NativeSelectOption value="all">All states</NativeSelectOption>
              <NativeSelectOption value="on">On</NativeSelectOption>
              <NativeSelectOption value="off">Off</NativeSelectOption>
              <NativeSelectOption value="unknown">Unknown</NativeSelectOption>
            </NativeSelect>
            <Button
              type="button"
              variant={onlyOverlaps ? "secondary" : "outline"}
              size="sm"
              aria-pressed={onlyOverlaps}
              onClick={() => setOnlyOverlaps((v) => !v)}
              className="h-8 text-xs"
            >
              Overlaps only
            </Button>
            {data.summary.packdeckGenerated > 0 ? (
              <Button
                type="button"
                variant={showPackdeck ? "secondary" : "outline"}
                size="sm"
                aria-pressed={showPackdeck}
                onClick={() => setShowPackdeck((v) => !v)}
                className="h-8 text-xs"
              >
                {`Show Packdeck-generated (${data.summary.packdeckGenerated})`}
              </Button>
            ) : null}
            <span role="status" className="ml-auto text-xs text-muted-foreground tabular-nums">
              {`${filtered.length} shown`}
            </span>
          </div>

          {data.warnings.length > 0 ? (
            <Alert variant="warning" className="shrink-0">
              <InfoIcon className="size-4" />
              {data.incomplete ? <AlertTitle>Plugin list may be incomplete. Fix what is named below, then choose Refresh.</AlertTitle> : null}
              <AlertDescription className="flex min-w-0 flex-col gap-1 text-xs [overflow-wrap:anywhere]">
                {data.warnings.map((w, i) => <span key={i}>{w}</span>)}
              </AlertDescription>
            </Alert>
          ) : null}

          {filtered.length === 0 ? (() => {
            const noOtherFilters = agentFilter === "all" && stateFilter === "all" && !onlyOverlaps && !search.trim()
            const onlyPackdeckExists = data.summary.thirdParty === 0 && data.summary.packdeckGenerated > 0 && !showPackdeck && noOtherFilters
            if (data.incomplete && (data.plugins.length === 0 || onlyPackdeckExists)) return null
            return (
              <Empty className="my-6 max-w-[420px] self-center">
                <EmptyHeader>
                  <EmptyMedia variant="icon" className="size-10 rounded-xl bg-brand-soft text-brand-foreground">
                    <PuzzleIcon />
                  </EmptyMedia>
                  <EmptyTitle className="text-[14px] font-semibold">
                    {data.plugins.length === 0
                      ? "No native agent plugins found"
                      : onlyPackdeckExists
                        ? "No third-party plugins found"
                        : "No plugins match the current filters"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {data.plugins.length === 0
                      ? `Packdeck scanned Claude Code, Codex, ${agentName("grok")}, and Antigravity plugin folders and settings without making any changes.`
                      : onlyPackdeckExists
                        ? `Only ${data.summary.packdeckGenerated} Packdeck-generated plugin${data.summary.packdeckGenerated === 1 ? " was" : "s were"} found. Toggle below to view them.`
                        : "Adjust your search or filters to see other installed plugins."}
                  </EmptyDescription>
                </EmptyHeader>
                {onlyPackdeckExists ? (
                  <Button variant="outline" size="sm" onClick={() => setShowPackdeck(true)}>
                    {`Show Packdeck-generated (${data.summary.packdeckGenerated})`}
                  </Button>
                ) : data.plugins.length > 0 ? (
                  <Button variant="outline" size="sm" onClick={clearFilters}>Clear filters</Button>
                ) : null}
              </Empty>
            )
          })() : (
            <div className="flex flex-col gap-2.5 pb-4">
              {filtered.map((plugin) => (
                <PluginCard key={JSON.stringify([plugin.id, plugin.installPath])} plugin={plugin} />
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}
