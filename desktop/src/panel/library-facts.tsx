// The second line Show details adds under every Library row: where it comes from, its tags, how many agents use it, and
// whatever sets it apart. What does not fit the line is in the item's panel.
import { HarnessIcon } from "@/components/harness-icons"
import { LockIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"

import { agentStatusLabel, commandDuplicateState, commandStatusLabel, entityStateLabel, hookStatusLabel, mcpStatusLabel } from "./hub-shared"
import type { LibraryEntry } from "./library-model"
import { agentStatusText, followsSwitch, NO_READER_NOTE, packName, readerless, skillSwitchText, tagBadgeClass, type HarnessSkillState } from "./model"
import { modPluginLabel } from "./mods-model"
import { usePanel } from "./panel-state"
import { builtLabel, builtTitle, SharedSwitchBadge } from "./parts"

const MOVED = { text: "Moved aside", why: "Packdeck keeps its files and puts them back when you switch it on." }

function Fact({ text, why, warn }: { text: string; why?: string; warn?: boolean }) {
  return <Badge variant={warn ? "warning" : "secondary"} title={why ?? text} className="max-w-56 shrink-0 font-normal"><span className="truncate">{text}</span></Badge>
}

function statusText(entry: LibraryEntry) {
  if (entry.kind === "skills") return skillSwitchText(entry.record)
  if (entry.kind === "mods") return modPluginLabel(entry.record)
  if (entry.control.type !== "switch") return ""
  return entry.kind === "hooks" ? hookStatusLabel(entry.record) : entry.kind === "agents" ? agentStatusLabel(entry.record) : entry.kind === "mcp" ? mcpStatusLabel(entry.record) : commandStatusLabel(entry.record)
}

function AgentFact({ state, name, status }: { state: HarnessSkillState; name: string; status: string }) {
  return (
    <Badge variant="secondary" title={state.detail ?? `${name} ${status}`} className="shrink-0 gap-1 px-1.5 font-normal text-muted-foreground">
      <HarnessIcon harness={state.harness} className="size-3" />{state.canToggle ? null : <LockIcon className="size-3" />}{`${name} ${status}`}
    </Badge>
  )
}

export function EntryFacts({ entry, labels }: { entry: LibraryEntry; labels: Record<string, string> }) {
  const { packFor } = usePanel()
  const pack = packFor(entry.packId)
  const source = entry.kind === "skills" ? entry.record.sourceLabel : packName({ packId: entry.packId, pack })
  const { duplicate, record } = entry
  const status = statusText(entry)
  const moved = entry.kind !== "skills" ? Boolean(("stashed" in record && record.stashed) || ("quarantined" in record && record.quarantined)) : entry.record.quarantined
  return (
    <span data-testid="row-details" className="mt-1 flex h-5 flex-wrap items-center gap-1.5 overflow-hidden text-xs leading-5 text-muted-foreground">
      <span className="max-w-48 truncate">{source}</span>
      {entry.tags.map((tag) => <Badge key={tag} variant="outline" className={`max-w-40 shrink-0 ${tagBadgeClass(tag)}`}><span className="truncate">{tag}</span></Badge>)}
      {status ? <span className="shrink-0">{status}</span> : null}
      {moved ? <Fact {...MOVED} warn /> : null}
      {duplicate && duplicate.status !== "unique" && duplicate.status !== "active-duplicate" && duplicate.status !== "possible-duplicate" && duplicate.status !== "check-incomplete" ? <Fact text={entityStateLabel(entry.kind === "commands" ? commandDuplicateState(entry.record) : duplicate.status)} why={duplicate.detail} warn={duplicate.status !== "symlink-alias"} /> : null}
      {entry.kind === "hooks" ? <Fact text={[entry.record.event, entry.record.matcher].filter(Boolean).join(" · ")} /> : null}
      {entry.kind === "mcp" ? <Fact text={entry.record.transport} /> : null}
      {entry.kind === "skills" ? <SkillFacts entry={entry} labels={labels} /> : null}
    </span>
  )
}

function SkillFacts({ entry: { record: item }, labels }: { entry: Extract<LibraryEntry, { kind: "skills" }>; labels: Record<string, string> }) {
  const built = item.pack.builtWithAi
  return (
    <>
      {item.system ? <Fact text="System" /> : null}
      {item.canToggle ? <SharedSwitchBadge pack={item.packId} name={item.name} copies={item.copies} reach={item.reach} /> : null}
      {item.isSymlink ? <Fact text="Linked" /> : null}
      {built ? <Fact text={builtLabel(built)} why={builtTitle(built)} /> : null}
      {item.installed && readerless(item) ? <Fact text="No agent reads it" why={NO_READER_NOTE} /> : null}
      {/* The row above names an agent that kept the skill on. */}
      {item.states.filter((state) => !item.kept.includes(state.harness) && !followsSwitch(item, state)).map((state) => (
        <AgentFact key={state.harness} state={state} name={labels[state.harness] ?? state.harness} status={agentStatusText(state.status)} />
      ))}
      {item.crew ? <span data-testid="crew-badge" className="contents"><Fact text={item.crew.text} why={item.crew.detail} /></span> : null}
      {item.crew?.warning ? <Fact text={item.crew.warning} warn /> : null}
    </>
  )
}
