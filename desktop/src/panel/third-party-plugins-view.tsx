// Read-only view of installed third-party native agent plugins across Claude Code,
// Codex, Grok Build, and Antigravity. Never runs an agent CLI or edits any file.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { InfoIcon, PuzzleIcon, ShieldAlertIcon, TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"

import { agentName, oldAgentNames } from "../../../src/harness-registry"
import type { NativeMod, NativePluginAgent, NativePluginRecord, NativePluginReport, NativePluginState } from "../../../src/native-plugins"
import { COLUMN } from "./home-parts"
import { request } from "./model"
import { modCounts, modLabel, modLine, modPlace, modRecords } from "./mods-model"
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

// The card's warnings speak for the copy whose parts it lists, and not for every file there that may declare a mod.
function inWarnings(plugin: NativePluginRecord, mod: NativeMod) {
  if (mod.installPath !== plugin.installPath) return false
  return mod.declaredIn === "." || plugin.warnings.some((warning) => warning.endsWith(` ${mod.declaredIn}`) || warning.endsWith(` ./${mod.declaredIn}`))
    || Boolean(plugin.unopenedFolders?.some(({ folder }) => mod.declaredIn.startsWith(`${folder}/`)))
}
const shownMods = (plugin: NativePluginRecord) => (plugin.mods ?? []).filter((mod) => !mod.unknown || !inWarnings(plugin, mod))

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
      label: `${plugin.parts.mcpServers.length} tool server${plugin.parts.mcpServers.length === 1 ? "" : "s"}`,
      detail: plugin.parts.mcpServers.join(", "),
      kind: "mcp",
    })
  }
  for (const extra of plugin.parts.other) {
    // The mods are counted from every installed copy, as they are listed.
    if (extra.kind === "mod") continue
    out.push({
      label: `${extra.count} ${extra.kind}`,
      detail: `${extra.count} ${extra.kind}`,
      kind: "other",
    })
  }
  const mods = shownMods(plugin)
  if (mods.length) out.push({ label: modCounts(mods).join(" · "), detail: mods.map(modPlace).join(", "), kind: "other" })
  return out
}

const modsOf = (plugin: NativePluginRecord) => modRecords(shownMods(plugin).map((mod) => ({ ...mod, pluginId: plugin.pluginId, state: plugin.state })))

function PluginMods({ plugin }: { plugin: NativePluginRecord }) {
  const { state, actions } = usePanel()
  const mods = modsOf(plugin)
  if (!mods.length) return null
  const copies = new Set(mods.map(({ folder }) => folder))
  return (
    <ul aria-label={`Mods in ${plugin.name}`} className="m-0 -mx-1.5 flex list-none flex-col p-0">
      {mods.map(({ id, mod, folder }) => {
        const open = state.reader?.kind === "mod" && state.reader.modId === id
        return (
          <li key={id}>
            <button type="button" data-mod-id={id} data-focus-key={`mod-inspect:${id}`} aria-expanded={open} onClick={() => open ? actions.closeReader() : actions.openModInspector(id)}
              className={`flex min-h-8 w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-[13px] outline-none hover:bg-surface focus-visible:outline-2 focus-visible:outline-brand ${open ? "bg-surface" : ""}`}>
              <Badge variant={mod.problem ? "warning" : "secondary"}>{modLabel(mod)}</Badge>
              <span className="min-w-0 flex-1 text-muted-foreground [overflow-wrap:anywhere]">{modLine(mod)}{copies.size > 1 || folder !== plugin.installPath ? <span className="block font-mono text-[11px]">{folder}</span> : null}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

function PluginCard({ plugin }: { plugin: NativePluginRecord }) {
  const badge = STATE_BADGE[plugin.state]
  const parts = partsSummaryText(plugin)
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
            <div className="truncate text-sm font-semibold">{plugin.name}</div>
            <div className="text-xs text-muted-foreground">{plugin.agentLabel}{plugin.version ? ` · version ${plugin.version}` : ""}</div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {plugin.packdeckTakeover ? (
            <Badge variant="brand" title={plugin.packdeckPackId}>Packdeck runs its skills</Badge>
          ) : plugin.origin === "packdeck-generated" ? (
            <Badge variant="outline">Made by Packdeck</Badge>
          ) : plugin.origin === "unknown" ? (
            <Badge variant="outline" title="Packdeck could not read state.json to check whether it made this plugin">Origin unknown</Badge>
          ) : null}
          <Badge variant={badge.variant} title={plugin.stateDetail}>
            {badge.label}
          </Badge>
        </div>
      </div>

      {plugin.description ? (
        <p className="text-[13px] leading-relaxed text-muted-foreground">{plugin.description}</p>
      ) : null}

      {parts.length > 0 || (!plugin.unopenedFolders?.length && !plugin.installationUnknown) ? (
        <p className="text-xs text-muted-foreground">{parts.length ? parts.map((part) => part.kind === "mcp" ? `${part.label} (${part.detail})` : part.label).join(" · ") : "Packdeck found nothing inside it."}</p>
      ) : null}

      <PluginMods plugin={plugin} />

      {plugin.overlaps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-warning-border bg-warning-soft px-2.5 py-1.5 text-xs text-warning-foreground">
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          <span className="font-medium">Your profiles have some of it too:</span>
          {plugin.overlaps.map((item, idx) => (
            <Badge
              key={`${item.profile}:${item.kind}:${item.name}:${idx}`}
              variant="outline"
              className="h-5 border-warning-border bg-background/80 px-1.5 text-xs font-normal text-foreground"
            >
              {item.profile}{item.profileOn ? " (on)" : " (off)"}: {item.name}
            </Badge>
          ))}
        </div>
      ) : null}

      {plugin.warnings.length > 0 ? (
        <div
          role="region"
          aria-label={`Warnings for ${plugin.name}`}
          className="flex flex-col gap-1 rounded-md border border-warning-border bg-warning-soft/60 px-2.5 py-1.5 text-xs text-warning-foreground"
        >
          {plugin.warnings.map((warning, idx) => (
            <div key={idx} className="flex items-start gap-1.5">
              <ShieldAlertIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 [overflow-wrap:anywhere]">{warning}</span>
            </div>
          ))}
        </div>
      ) : null}

      <details className="text-xs text-muted-foreground">
        <summary className="w-fit cursor-pointer rounded-sm outline-none select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand">Details</summary>
        <div className="mt-2 flex flex-col gap-1.5 rounded-md border bg-surface px-2.5 py-2">
          <div><span className="font-medium text-foreground">State:</span> {plugin.stateDetail}</div>
          <div><span className="font-medium text-foreground">Id:</span> <span className="font-mono break-all">{plugin.pluginId}</span></div>
          <div><span className="font-medium text-foreground">From:</span> {[plugin.marketplace, plugin.source].filter(Boolean).join(" · ")}</div>
          <div>
            <span className="font-medium text-foreground">Folder:</span>{" "}
            <span className="font-mono text-xs break-all">{plugin.installPath ?? (plugin.installationUnknown ? "Could not check" : "The agent does not say")}</span>
          </div>
          {plugin.unopenedFolders?.length ? (
            <div className="flex flex-col gap-0.5">
              <span className="font-medium text-foreground">Unopened folders:</span>
              <ul className="flex flex-col gap-0.5">
                {plugin.unopenedFolders.map((folder) => (
                  <li key={folder.path} className="[overflow-wrap:anywhere]">
                    <span className="font-mono text-xs text-foreground">{folder.path}</span>{" "}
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
                  <span className="font-mono text-xs break-words">{part.detail}</span>
                  {part.kind === "mcp" ? <span className="ml-1 text-muted-foreground">(names only)</span> : null}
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
  const { state, set, generation } = usePanel()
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
  }, [state.data, generation])

  React.useEffect(() => {
    set({ pluginMods: data?.plugins.flatMap(modsOf) ?? [] })
    return () => set({ pluginMods: [] })
  }, [data, set])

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
          ...shownMods(p).map((mod) => `mod ${modPlace(mod)}`),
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
    <div className="min-h-0 flex-1 overflow-auto [scrollbar-gutter:stable]">
      <div className={`flex min-h-full flex-col gap-3 pb-12 ${COLUMN}`}>
      <p className="text-[13px] text-muted-foreground">These came with your agents. Packdeck only reads them: it changes none, and it never shows a secret value.</p>

      {error ? (
        <Alert variant="destructive">
          <TriangleAlertIcon className="size-4" />
          <AlertDescription>{`Packdeck could not read the plugins: ${error}`}</AlertDescription>
        </Alert>
      ) : null}

      {loading && !data ? (
        <div className="m-auto flex items-center gap-2 py-12 text-sm text-muted-foreground">
          <Spinner />Reading your agents' plugins…
        </div>
      ) : data ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label="Filter plugins by agent"
              size="sm"
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value as NativePluginAgent | "all")}
              className="[&_select]:h-8 [&_select]:text-[13px]"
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
              className="[&_select]:h-8 [&_select]:text-[13px]"
            >
              <NativeSelectOption value="all">All states</NativeSelectOption>
              <NativeSelectOption value="on">On</NativeSelectOption>
              <NativeSelectOption value="off">Off</NativeSelectOption>
              <NativeSelectOption value="unknown">Unknown</NativeSelectOption>
            </NativeSelect>
            {data.summary.overlapping > 0 || onlyOverlaps ? (
              <Button type="button" variant={onlyOverlaps ? "secondary" : "outline"} size="sm" aria-pressed={onlyOverlaps} onClick={() => setOnlyOverlaps((v) => !v)} className="h-8 text-[13px]">
                {`Also in a profile (${data.summary.overlapping})`}
              </Button>
            ) : null}
            {data.summary.packdeckGenerated > 0 ? (
              <Button
                type="button"
                variant={showPackdeck ? "secondary" : "outline"}
                size="sm"
                aria-pressed={showPackdeck}
                onClick={() => setShowPackdeck((v) => !v)}
                className="h-8 text-[13px]"
              >
                {`Made by Packdeck (${data.summary.packdeckGenerated})`}
              </Button>
            ) : null}
            <span role="status" className="ml-auto text-[13px] text-muted-foreground tabular-nums">
              {`${filtered.length} shown`}
            </span>
          </div>

          {data.warnings.length > 0 ? (
            <Alert variant="warning" className="shrink-0">
              <InfoIcon className="size-4" />
              {data.incomplete ? <AlertTitle>Plugin list may be incomplete. Fix what is named below, then choose Refresh under View.</AlertTitle> : null}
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
                  <EmptyTitle className="text-sm font-semibold">
                    {data.plugins.length === 0
                      ? "No plugins found"
                      : onlyPackdeckExists
                        ? "No plugins but Packdeck's own"
                        : "Nothing matches your search or filters."}
                  </EmptyTitle>
                  <EmptyDescription>
                    {data.plugins.length === 0
                      ? `Packdeck looked in Claude Code, Codex, ${agentName("grok")} and Antigravity.`
                      : onlyPackdeckExists
                        ? `Packdeck made the ${data.summary.packdeckGenerated === 1 ? "one plugin" : `${data.summary.packdeckGenerated} plugins`} your agents have.`
                        : "Change them to see your other plugins."}
                  </EmptyDescription>
                </EmptyHeader>
                {onlyPackdeckExists ? (
                  <Button variant="outline" size="sm" onClick={() => setShowPackdeck(true)}>
                    {`Show what Packdeck made (${data.summary.packdeckGenerated})`}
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
    </div>
  )
}
