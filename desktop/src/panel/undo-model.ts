// Pure Undo target planning for hooks, MCP servers, subagents, slash commands, and batch switches.
// Imported by both the panel and Node's test runner, so it imports types only.
import type { AgentRecord, HarnessEntityState, HarnessId, HookRecord, McpServerRecord, SlashCommandRecord } from "../../../src/types.ts"

export type EntityUndoItem = (
  | { kind: "hook"; id: string; enabled: boolean; harness?: HarnessId; sourceKind?: "installed" | "library" | "policy" }
  | { kind: "agent"; id: string; enabled: boolean; harness?: HarnessId; sourceKind?: "installed" | "library" }
  | { kind: "mcp"; id: string; enabled: boolean; harness?: HarnessId; sourceKind?: "installed" | "library" }
  | { kind: "command"; id: string; enabled: boolean; sourceKind?: "installed" | "library" }
) & { expect?: string }

export type { SkillBatchUndoTarget } from "../../../src/skill-batch-undo.ts"

export function hookUndoItem(hook: HookRecord | undefined, nextEnabled: boolean, harness?: HarnessId): EntityUndoItem | null {
  // Library hooks require a SHA-256 yes to turn back on; enforced hooks cannot be toggled.
  if (!hook || hook.sourceKind === "library" || hook.enforced) return null
  const target = harness ? hook.states.find((s) => s.harness === harness) : hook.states.find((s) => s.canToggle) ?? hook.states[0]
  if (!target || !target.canToggle || target.mode === "read-only") return null
  const isOn = target.status === "on"
  if (isOn === nextEnabled) return null
  return { kind: "hook", id: hook.id, enabled: isOn, ...(harness ? { harness } : {}) }
}

export function agentUndoItem(agent: AgentRecord | undefined, nextEnabled: boolean, harness?: HarnessId): EntityUndoItem | null {
  if (!agent || agent.sourceKind === "library") return null
  const target = harness ? agent.states.find((s) => s.harness === harness) : agent.states.find((s) => s.canToggle) ?? agent.states[0]
  if (!target || !target.canToggle || target.mode === "read-only") return null
  const isOn = target.status === "on"
  if (isOn === nextEnabled) return null
  return { kind: "agent", id: agent.id, enabled: isOn, ...(harness ? { harness } : {}) }
}

export function mcpUndoItem(mcp: McpServerRecord | undefined, nextEnabled: boolean, harness?: HarnessId): EntityUndoItem | null {
  // Library MCP servers require a SHA-256 yes to turn back on.
  if (!mcp || mcp.sourceKind === "library" || mcp.readOnlyReason) return null
  if (!mcp.states.some((s) => s.canToggle && (!harness || s.harness === harness))) return null
  const isOn = Boolean(mcp.enabled) && !mcp.stashed
  if (isOn === nextEnabled) return null
  return { kind: "mcp", id: mcp.id, enabled: isOn, ...(harness ? { harness } : {}) }
}

export function commandUndoItem(cmd: SlashCommandRecord | undefined, nextEnabled: boolean): EntityUndoItem | null {
  if (!cmd || cmd.sourceKind !== "installed" || (cmd.isSymlink && !cmd.quarantined)) return null
  if (!cmd.states.some((s) => s.canToggle)) return null
  const isOn = !cmd.quarantined
  if (isOn === nextEnabled) return null
  return { kind: "command", id: cmd.id, enabled: isOn }
}

// Moving or editing the item itself switches it for every agent that reads it. Only an agent's own setting for the item,
// or the item's only reader, leaves one agent for the message to name.
export function switchesOneAgent(kind: EntityUndoItem["kind"], states: readonly HarnessEntityState[] = [], harness?: HarnessId): boolean {
  const mode = states.find((state) => state.harness === harness)?.mode
  return states.length === 1 || (kind !== "mcp" && (mode === "config" || mode === "disabled-hooks"))
}

type Switch = { id: string; harness?: HarnessId; enabled: boolean }
type Outcome = {
  changed?: boolean
  undoKeys?: Record<string, string>
  undoHarness?: HarnessId
  changedTargets?: Switch[]
  results?: { changed?: boolean; mcp?: McpServerRecord; command?: SlashCommandRecord }[]
}

// The visible row may be older than a CLI switch. Only the results from inside the write lock decide which
// requests get an inverse. Hook positions and MCP byte deltas depend on earlier removals, so reverse their order.
export function batchEntityUndo(kind: EntityUndoItem["kind"], items: readonly Switch[], value: unknown): EntityUndoItem[] {
  const result = value as Outcome
  if (kind === "hook" || kind === "agent") {
    return (result.changedTargets ?? []).toReversed().flatMap(({ id, harness, enabled }) => {
      const expect = result.undoKeys?.[id]
      return expect ? [{ kind, id, enabled: !enabled, expect, ...(harness ? { harness } : {}) }] : []
    })
  }
  const back: EntityUndoItem[] = []
  for (const entry of result.results ?? []) {
    const row = kind === "mcp" ? entry.mcp : entry.command
    if (!entry.changed || row?.sourceKind !== "installed") continue
    const target = items.find(({ id }) => id === row.id)
    const expect = result.undoKeys?.[row.id]
    if (target && expect) back.push({ kind, id: row.id, expect, enabled: !target.enabled, ...(target.harness ? { harness: target.harness } : {}) })
  }
  return back.reverse()
}

export function resolveEntityUndo(planned: EntityUndoItem, value: unknown): EntityUndoItem[] {
  const result = value as Outcome
  if (!result?.changed || planned.sourceKind === "library") return []
  const expect = result.undoKeys?.[planned.id]
  if (!expect) return []
  return [{ ...planned, expect, ...(result.undoHarness ? { harness: result.undoHarness } : {}) }]
}
