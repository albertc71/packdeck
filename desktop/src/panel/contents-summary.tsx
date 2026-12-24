// Expandable Contents counts card shared by Library packs and Profiles, surfacing needs-approval and refused counts.
import * as React from "react"

import { BotIcon, ChevronDownIcon, ChevronRightIcon, CommandIcon, ServerIcon, ShieldAlertIcon, WebhookIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

import { APPROVAL_UNREAD, summarizeContents } from "./hub-shared"
import { count, type AgentRecord, type HookRecord, type McpServerRecord, type PartItem, type SlashCommandRecord } from "./model"
import { usePanel } from "./panel-state"

export function ContentsSummary({
  label,
  focusKey,
  skillsCount,
  hooks,
  agents,
  mcpServers,
  commands,
  parts,
  partsError,
}: {
  label: string
  focusKey: string
  skillsCount: number
  hooks: HookRecord[]
  agents: AgentRecord[]
  mcpServers: McpServerRecord[]
  commands: SlashCommandRecord[]
  parts?: PartItem[]
  partsError?: string
}) {
  const { actions } = usePanel()
  const [open, setOpen] = React.useState(false)
  const counts = React.useMemo(
    () => summarizeContents({ skills: skillsCount, hooks, agents: agents.length, mcpServers, commands: commands.length, parts }),
    [skillsCount, hooks, agents.length, mcpServers, commands.length, parts],
  )

  if (!partsError && counts.hooks === 0 && counts.agents === 0 && counts.mcp === 0 && counts.commands === 0 && counts.needsApproval === 0 && counts.refused === 0) {
    return null
  }

  return (
    <section className="overflow-hidden rounded-lg border bg-surface/40" data-testid={`contents:${focusKey}`}>
      <button
        type="button"
        aria-expanded={open}
        data-focus-key={focusKey}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-xs hover:bg-surface/80"
      >
        {open ? <ChevronDownIcon className="size-3.5 text-muted-foreground" /> : <ChevronRightIcon className="size-3.5 text-muted-foreground" />}
        <span className="font-semibold">{label}</span>
        <Badge variant="secondary" className="font-normal tabular-nums">{count(counts.skills, "skill")}</Badge>
        {counts.hooks > 0 ? <Badge variant="secondary" className="font-normal tabular-nums">{count(counts.hooks, "hook")}</Badge> : null}
        {counts.agents > 0 ? <Badge variant="secondary" className="font-normal tabular-nums">{count(counts.agents, "agent")}</Badge> : null}
        {counts.mcp > 0 ? <Badge variant="secondary" className="font-normal tabular-nums">{counts.mcp} MCP</Badge> : null}
        {counts.commands > 0 ? <Badge variant="secondary" className="font-normal tabular-nums">{count(counts.commands, "command")}</Badge> : null}
        {counts.needsApproval > 0 ? (
          <Badge variant="warning" className="gap-1 tabular-nums">
            <ShieldAlertIcon className="size-3" />{counts.needsApproval} needs approval
          </Badge>
        ) : null}
        {counts.refused > 0 ? (
          <Badge variant="destructive" className="tabular-nums">{counts.refused} refused</Badge>
        ) : null}
        {partsError ? (
          <Badge variant="warning" className="gap-1" title={partsError}>Part status unavailable</Badge>
        ) : null}
      </button>

      {open ? (
        <div className="flex flex-col gap-2 border-t bg-background p-3 text-xs">
          {partsError ? (
            <div className="rounded border border-warning-border bg-warning-soft/60 px-2.5 py-1.5 text-warning-foreground">
              Part status unavailable: {partsError}
            </div>
          ) : null}
          {mcpServers.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="text-[11px] font-semibold text-muted-foreground uppercase">MCP servers</div>
              <div className="flex flex-wrap gap-1.5">
                {mcpServers.map((m) => (
                  <Button
                    key={m.id}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-auto gap-1.5 py-1 text-left font-normal"
                    onClick={() => actions.openMcpInspector(m.id, "overview")}
                  >
                    <ServerIcon className="size-3 text-muted-foreground" />
                    <span>{m.name}</span>
                    {m.refused || m.approvalStatus === "refused" ? (
                      <Badge variant="destructive" className="h-4 px-1 py-0 text-[9.5px]">Refused</Badge>
                    ) : m.approvalStatus === "allowed" ? (
                      <Badge variant="success" className="h-4 px-1 py-0 text-[9.5px]">Approved</Badge>
                    ) : m.sourceKind === "library" ? (
                      <Badge variant="warning" className="h-4 px-1 py-0 text-[9.5px]">{m.approvalStatus === "unread" ? APPROVAL_UNREAD : "Needs approval"}</Badge>
                    ) : null}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {commands.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="text-[11px] font-semibold text-muted-foreground uppercase">Commands</div>
              <div className="flex flex-wrap gap-1.5">
                {commands.map((c) => (
                  <Button
                    key={c.id}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-auto gap-1.5 py-1 font-mono text-[11px] font-normal"
                    onClick={() => actions.openCommandInspector(c.id, "overview")}
                  >
                    <CommandIcon className="size-3 text-muted-foreground" />
                    <span>{c.slashName}</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {hooks.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="text-[11px] font-semibold text-muted-foreground uppercase">Hooks</div>
              <div className="flex flex-wrap gap-1.5">
                {hooks.map((h) => (
                  <Button
                    key={h.id}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-auto gap-1.5 py-1 text-left font-normal"
                    onClick={() => actions.openHookInspector(h.id, "overview")}
                  >
                    <WebhookIcon className="size-3 text-muted-foreground" />
                    <span>{h.name}</span>
                    {h.refused || h.approvalStatus === "refused" ? (
                      <Badge variant="destructive" className="h-4 px-1 py-0 text-[9.5px]">Refused</Badge>
                    ) : h.approvalStatus === "allowed" ? (
                      <Badge variant="success" className="h-4 px-1 py-0 text-[9.5px]">Approved</Badge>
                    ) : h.sourceKind === "library" ? (
                      <Badge variant="warning" className="h-4 px-1 py-0 text-[9.5px]">{h.approvalStatus === "unread" ? APPROVAL_UNREAD : "Needs approval"}</Badge>
                    ) : null}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

          {agents.length > 0 ? (
            <div className="flex flex-col gap-1">
              <div className="text-[11px] font-semibold text-muted-foreground uppercase">Agents</div>
              <div className="flex flex-wrap gap-1.5">
                {agents.map((a) => (
                  <Button
                    key={a.id}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="h-auto gap-1.5 py-1 text-left font-normal"
                    onClick={() => actions.openAgentInspector(a.id, "overview")}
                  >
                    <BotIcon className="size-3 text-muted-foreground" />
                    <span>{a.name}</span>
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}
