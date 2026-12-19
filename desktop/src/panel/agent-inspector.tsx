// Agent slide-over Inspector: Agent Overview (frontmatter, model, tools, raw prompt), Raw file, and Tags.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import {
  BotIcon,
  CheckIcon,
  CopyIcon,
  CpuIcon,
  GitCompareIcon,
  LockIcon,
  PlusIcon,
  TagIcon,
  TerminalIcon,
  WrenchIcon,
  XIcon,
} from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import {
  agentCanDirectToggle,
  agentIsOn,
  agentStatusLabel,
  agentTagKey,
  canAddAgentToProfile,
  entityStateLabel,
  firstToggleableAgentHarness,
} from "./hub-shared"
import { tagBadgeClass } from "./model"
import { usePanel, type InspectorTab } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

const AGENT_TABS: Array<[InspectorTab, string]> = [
  ["overview", "Overview"],
  ["raw", "Raw"],
  ["tags", "Tags"],
]

function formatFrontmatterValue(value: unknown): React.ReactNode {
  if (Array.isArray(value)) {
    return (
      <div className="flex flex-wrap gap-1">
        {value.map((item, idx) => (
          <Badge key={idx} variant="secondary" className="font-mono text-[10.5px]">{String(item)}</Badge>
        ))}
      </div>
    )
  }
  if (value !== null && typeof value === "object") {
    return <code className="font-mono text-[11px] break-all">{JSON.stringify(value)}</code>
  }
  return <span className="font-mono text-[11.5px] [overflow-wrap:anywhere]">{String(value)}</span>
}

export function AgentInspector({ agentId }: { agentId: string }) {
  const { state, set, subagents, tags, profiles, target, labels, actions } = usePanel()
  const [tagDraft, setTagDraft] = React.useState("")
  const [copiedKey, setCopiedKey] = React.useState<string | null>(null)
  const mounted = React.useRef(true)
  const latestCopy = React.useRef(0)
  const copyTimer = React.useRef<number | null>(null)
  React.useEffect(() => () => {
    mounted.current = false
    latestCopy.current++
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
  }, [])

  const agent = state.data ? (subagents.find((item) => item.id === agentId) ?? null) : (state.agentRead?.agent ?? null)
  const tab: InspectorTab = AGENT_TABS.some(([id]) => id === state.inspectorTab) ? state.inspectorTab : "overview"
  const key = agentTagKey(agentId)
  const agentTags = tags[key] ?? []
  const allLibraryTags = React.useMemo(
    () => (tab === "tags" ? [...new Set(Object.values(tags).flat())].sort((a, b) => a.localeCompare(b)) : []),
    [tab, tags],
  )
  const busy = state.busy

  const copyText = async (which: string, value: string) => {
    const attempt = ++latestCopy.current
    try {
      await navigator.clipboard.writeText(value)
      if (!mounted.current || attempt !== latestCopy.current) return
      setCopiedKey(which)
      set({ notice: "Copied" })
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => {
        if (mounted.current && attempt === latestCopy.current) setCopiedKey((curr) => (curr === which ? null : curr))
      }, 2000)
    } catch {
      if (!mounted.current || attempt !== latestCopy.current) return
      set({ error: "Couldn’t copy to the clipboard." })
    }
  }

  if (!agent) {
    return (
      <div className="flex flex-1 flex-col">
        <div className="flex items-center justify-between border-b bg-surface px-4 py-3">
          <DialogTitle className="text-base font-semibold">Agent not found</DialogTitle>
          <Button variant="ghost" size="icon-sm" aria-label="Close inspector" data-focus-key="close-inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
        <div className="p-4 text-xs text-muted-foreground">
          {state.readerError || "This agent is no longer present in the current snapshot."}
        </div>
      </div>
    )
  }

  const isOn = agentIsOn(agent)
  const canToggle = agentCanDirectToggle(agent)
  const frontmatter = state.agentRead?.frontmatter ?? agent.frontmatter ?? {}
  const frontmatterEntries = Object.entries(frontmatter)
  const rawPrompt = state.agentRead?.body ?? ""
  const fullContent = state.agentRead?.content ?? ""
  const tools = agent.tools ?? []
  const holders = profiles.filter((p) =>
    p.members.some((m) => m.kind === "agent" && (m.memberId === agent.id || (m.packId === agent.packId && m.memberName === agent.name))),
  )
  const inTarget = Boolean(target && holders.some((p) => p.name === target.name))

  return (
    <>
      <div className="flex items-start gap-2.5 border-b bg-surface px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <BotIcon className="size-4 shrink-0 text-foreground" />
            <DialogTitle className="truncate text-base font-semibold [overflow-wrap:anywhere]">{agent.name}</DialogTitle>
            <Badge variant="secondary" className="text-[10.5px]">
              {agent.agentKind === "persona" ? "Persona" : "Agent"}
            </Badge>
            {agent.sourceKind === "library" ? <Badge variant="outline" className="text-[10.5px]">{agent.packId}</Badge> : null}
            {agent.quarantined ? <Badge variant="warning">Quarantined</Badge> : null}
            {agent.isSymlink ? <Badge variant="secondary">Linked</Badge> : null}
            {agent.duplicateStatus.status === "active-duplicate" ? <Badge variant="destructive">Duplicate load</Badge> : null}
            {agent.duplicateStatus.status === "shadowed" ? <Badge variant="warning">Shadowed</Badge> : null}
          </div>
          <div className="sub mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={agent.sourceFile}>
            {agent.sourceKind} · {agent.relativePath || agent.sourceFile}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className={`text-xs font-medium ${isOn && canToggle ? "text-success-foreground" : "text-muted-foreground"}`}>
            {agentStatusLabel(agent)}
          </span>
          {canToggle ? (
            <PanelSwitch
              checked={isOn}
              label={`Switch agent ${agent.name}`}
              disabled={busy}
              onChange={() => actions.toggleAgentEntity(agent.id, !isOn, firstToggleableAgentHarness(agent))}
            />
          ) : null}
          <Button variant="outline" size="sm" disabled={!fullContent} onClick={() => void copyText("all", fullContent)}>
            {copiedKey === "all" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
            {copiedKey === "all" ? "Copied" : "Copy"}
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Close inspector" data-focus-key="close-inspector" onClick={actions.closeReader}>
            <XIcon />
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1 border-b bg-surface px-4 py-1.5">
        <div role="tablist" aria-label="Inspector sections" className="flex flex-wrap items-center gap-1">
          {AGENT_TABS.map(([id, label]) => {
            const active = tab === id
            return (
              <Button
                key={id}
                type="button"
                role="tab"
                aria-label={label}
                aria-selected={active}
                variant={active ? "secondary" : "ghost"}
                size="sm"
                data-focus-key={`inspector-tab:${id}`}
                onClick={() => set({ inspectorTab: id })}
                className={`h-7 px-2.5 text-xs ${active ? "font-semibold text-foreground" : "text-muted-foreground"}`}
              >
                {label}
                {id === "tags" && agentTags.length ? <span className="ml-1 font-mono text-[10.5px] opacity-70">{agentTags.length}</span> : null}
              </Button>
            )
          })}
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-focus-key="inspector-test-terminal"
          data-testid="inspector-test-terminal"
          onClick={() => actions.openTerminalTest({ kind: "agent", id: agent.id })}
          className="ml-auto h-7 gap-1.5 px-2.5 text-xs"
        >
          <TerminalIcon className="size-3.5" />Test in terminal
        </Button>
      </div>

      <div className="doc-scroll min-h-0 flex-1 overflow-auto p-4">
        {tab === "overview" ? (
          <div data-testid="agent-overview" className="flex flex-col gap-4">
            {agent.duplicateStatus.status !== "unique" ? (
              <section className="flex flex-col gap-2">
                <Cap>Duplicate / shadow status</Cap>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-soft p-3 text-xs text-warning-foreground">
                  <div className="min-w-0 flex-1">
                    <b className="font-semibold">{agent.duplicateStatus.status === "active-duplicate" ? "Active duplicate load" : agent.duplicateStatus.status === "shadowed" ? "Shadowed agent" : "Symlink alias"}</b>
                    {agent.duplicateStatus.detail ? <div className="mt-0.5 text-foreground">{agent.duplicateStatus.detail}</div> : null}
                  </div>
                  <Button type="button" variant="outline" size="xs" disabled={busy} onClick={actions.runDeduplicate}>
                    <GitCompareIcon data-icon="inline-start" />Deduplicate
                  </Button>
                </div>
              </section>
            ) : null}

            <section className="flex flex-col gap-2">
              <Cap>Model &amp; tools</Cap>
              <div className="grid grid-cols-2 gap-3 rounded-lg border bg-card p-3 text-xs max-[520px]:grid-cols-1">
                <div>
                  <div className="text-[11px] text-muted-foreground">Model</div>
                  <div className="mt-1" data-testid="agent-model">
                    <Badge variant="outline" className="gap-1 font-mono text-xs">
                      <CpuIcon className="size-3" />
                      {agent.model || "Default (inherited)"}
                    </Badge>
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-muted-foreground">Tools</div>
                  <div className="mt-1 flex flex-wrap gap-1" data-testid="agent-tools">
                    {tools.length > 0 ? tools.map((tool) => (
                      <Badge key={tool} variant="secondary" className="gap-1 font-mono text-[11px]">
                        <WrenchIcon className="size-2.5" />{tool}
                      </Badge>
                    )) : <span className="text-muted-foreground">Default / unrestricted</span>}
                  </div>
                </div>
                {agent.description ? (
                  <div className="col-span-full border-t pt-2">
                    <div className="text-[11px] text-muted-foreground">Description</div>
                    <p className="mt-0.5 text-xs text-foreground">{agent.description}</p>
                  </div>
                ) : null}
                <div className="col-span-full border-t pt-2">
                  <div className="text-[11px] text-muted-foreground">Source file</div>
                  <div className="font-mono text-[11px] break-all text-sidebar-foreground">{agent.sourceFile}</div>
                </div>
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <Cap>Frontmatter</Cap>
              {frontmatterEntries.length > 0 ? (
                <div data-testid="agent-frontmatter" className="overflow-hidden rounded-lg border bg-card">
                  <Table>
                    <TableBody>
                      {frontmatterEntries.map(([field, value]) => (
                        <TableRow key={field} className="hover:bg-transparent">
                          <TableCell className="w-36 px-3 py-2 align-top font-mono text-[11.5px] font-semibold text-muted-foreground">{field}</TableCell>
                          <TableCell className="px-3 py-2 whitespace-normal">{formatFrontmatterValue(value)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <div data-testid="agent-frontmatter" className="rounded-lg border bg-card px-3 py-2.5 text-xs text-muted-foreground">
                  No structured frontmatter fields declared.
                </div>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <Cap>Raw prompt</Cap>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={!rawPrompt}
                  onClick={() => void copyText("prompt", rawPrompt)}
                >
                  {copiedKey === "prompt" ? <CheckIcon data-icon="inline-start" /> : <CopyIcon data-icon="inline-start" />}
                  {copiedKey === "prompt" ? "Copied" : "Copy prompt"}
                </Button>
              </div>
              {state.readerError ? (
                <Alert variant="destructive"><AlertDescription>{state.readerError}</AlertDescription></Alert>
              ) : state.agentRead === null ? (
                <p className="text-xs text-muted-foreground">Loading prompt…</p>
              ) : (
                <pre
                  data-testid="agent-raw-prompt"
                  className="max-h-72 overflow-auto rounded-lg border bg-muted p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]"
                >
                  {rawPrompt.trim() || "(empty prompt body)"}
                </pre>
              )}
            </section>

            <section className="flex flex-col gap-2">
              <Cap>Per-harness status</Cap>
              <div className="flex flex-col gap-1.5">
                {agent.states.map((st) => {
                  const name = labels[st.harness] ?? st.harness
                  const stateOn = st.status === "on"
                  return (
                    <div key={st.harness} className="flex items-center gap-2.5 rounded-lg border bg-card px-3 py-2">
                      <HarnessIcon harness={st.harness} className="size-4 text-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold">{name}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {entityStateLabel(st.status)} · {st.mode}{st.detail ? ` · ${st.detail}` : ""}
                        </div>
                      </div>
                      {st.canToggle && agent.sourceKind !== "library" ? (
                        <PanelSwitch
                          checked={stateOn}
                          label={`Toggle ${agent.name} for ${name}`}
                          disabled={busy}
                          onChange={() => actions.toggleAgentEntity(agent.id, !stateOn, st.harness)}
                        />
                      ) : (
                        <Badge variant="secondary" className="gap-1 text-[10.5px]">
                          <LockIcon className="size-2.5" />
                          {agent.sourceKind === "library" ? "Via profiles" : entityStateLabel(st.status)}
                        </Badge>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>

            <section className="flex flex-col gap-2">
              <Cap>In profiles</Cap>
              <div className="flex flex-wrap gap-1.5">
                {holders.length
                  ? holders.map((q) => <Badge key={q.name} variant={q.on ? "success" : "secondary"}>{`${q.name} · ${q.on ? "on" : "off"}`}</Badge>)
                  : <span className="text-xs text-muted-foreground">None yet</span>}
              </div>
              {target && !inTarget && canAddAgentToProfile(agent) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  disabled={busy}
                  onClick={() => actions.addEntityToProfile(target.name, agent.packId, "agent", agent.id, agent.name)}
                >
                  <PlusIcon data-icon="inline-start" />{`Add to ${target.name}`}
                </Button>
              ) : null}
            </section>
          </div>
        ) : null}

        {tab === "raw" ? (
          <div className="flex flex-col gap-2.5">
            {state.readerError ? (
              <Alert variant="destructive"><AlertDescription>{state.readerError}</AlertDescription></Alert>
            ) : state.agentRead === null ? (
              <p className="text-xs text-muted-foreground">Loading file…</p>
            ) : (
              <>
                <code className="truncate font-mono text-xs text-muted-foreground">{agent.sourceFile}</code>
                <pre className="rounded-lg border bg-muted p-3 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {fullContent}
                </pre>
              </>
            )}
          </div>
        ) : null}

        {tab === "tags" ? (
          <div className="flex flex-col gap-4">
            <section className="flex flex-col gap-2">
              <Cap>Agent tags</Cap>
              <div className="flex flex-wrap gap-1.5">
                {agentTags.length ? agentTags.map((tag) => (
                  <Badge key={tag} variant="outline" className={`gap-1 pr-1 ${tagBadgeClass(tag)}`}>
                    <TagIcon className="size-2.5" />
                    <span>{tag}</span>
                    <button
                      type="button"
                      aria-label={`Remove tag ${tag}`}
                      disabled={busy}
                      onClick={() => actions.setSkillTags(key, agentTags.filter((t) => t !== tag))}
                      className="ml-0.5 rounded-full p-0.5 hover:bg-background/40"
                    >
                      <XIcon className="size-2.5" />
                    </button>
                  </Badge>
                )) : <span className="text-xs text-muted-foreground">Untagged</span>}
              </div>
              <form
                className="flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  const additions = tagDraft.split(",").map((t) => t.trim()).filter(Boolean)
                  if (!additions.length) return
                  actions.setSkillTags(key, [...agentTags, ...additions])
                  setTagDraft("")
                }}
              >
                <Input
                  aria-label="Add tag"
                  placeholder="Add tag (comma separated)..."
                  className="h-8 flex-1 text-xs"
                  value={tagDraft}
                  disabled={busy}
                  onChange={(e) => setTagDraft(e.target.value)}
                />
                <Button type="submit" size="sm" disabled={busy || !tagDraft.trim()}>Add tag</Button>
              </form>
            </section>
            {allLibraryTags.length ? (
              <section className="flex flex-col gap-2">
                <Cap>Quick-pick existing tags</Cap>
                <div className="flex flex-wrap gap-1.5">
                  {allLibraryTags.map((tag) => {
                    const has = agentTags.some((t) => t.toLowerCase() === tag.toLowerCase())
                    return (
                      <Button
                        key={tag}
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={busy}
                        onClick={() => {
                          const next = has
                            ? agentTags.filter((t) => t.toLowerCase() !== tag.toLowerCase())
                            : [...agentTags, tag]
                          actions.setSkillTags(key, next)
                        }}
                        className={`h-6 rounded-full px-2.5 text-[11px] ${has ? tagBadgeClass(tag) : ""}`}
                      >
                        {has ? `✓ ${tag}` : `+ ${tag}`}
                      </Button>
                    )
                  })}
                </div>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  )
}
