import type { State } from "./panel-state"

export type OrganizerGroup = { keys: string[]; why: string }
export type OrganizerReply = { tags: Array<{ key: string; add: string[] }>; duplicates: OrganizerGroup[]; drift: OrganizerGroup[] }
export type OrganizerRequest = { sha256: string; snapshot: string; bytes: number; skills: number; omitted: number; unaudited: number; incompleteRoots: string[]; total: number; page: number; pages: number; reply: OrganizerReply | null; replyWarning?: string; sendable: string[]; sendSystem?: { version: number; text: string }; sendNote?: { version: number; text: string }; prompt: { id: string; version: number; text: string }; audit: { duplicates: OrganizerGroup[]; drift: OrganizerGroup[] } }
export type TagPick = { key: string; tag: string }
export type OrganizerSelections = Record<string, { reply: string; picked: TagPick[] }>

type Batch = Pick<OrganizerRequest, "sha256" | "snapshot" | "page">
export const organizerBatch = ({ sha256, snapshot, page }: Batch) => `${page}:${snapshot}:${sha256}`

export function receivedOrganizerReply(selections: OrganizerSelections, shown: OrganizerRequest, reply: OrganizerReply) {
  const { [organizerBatch(shown)]: remembered, ...remaining } = selections
  const current = { ...shown, reply, replyWarning: undefined }
  if (remembered?.reply === JSON.stringify(reply)) return { organizer: { shown: current, reply, picked: remembered.picked }, organizerSelections: selections }
  const picked = reply.tags.flatMap((t) => t.add.map((tag) => ({ key: t.key, tag })))
  return { organizer: { shown: current, reply, picked }, organizerSelections: remaining }
}

export function organizerCompletion(pending: string | undefined, selected: Batch | undefined, completed: Batch & { send: string }) {
  if (pending !== completed.send) return "superseded"
  return selected && organizerBatch(selected) === organizerBatch(completed) ? "current" : "clear-progress"
}

export function finishOrganizerSend(
  state: Pick<State, "organizer" | "organizerSelections" | "sending">,
  completed: Batch & { send: string },
  done: Partial<Pick<State, "error" | "notice">>,
  reply: OrganizerReply | null,
  stale: boolean,
): Partial<State> {
  const selected = state.organizer
  const completion = organizerCompletion(state.sending.organizer?.send, selected?.shown, completed)
  if (completion === "superseded") return {}
  const { organizer: _, ...rest } = state.sending
  if (!selected || completion !== "current") return { sending: rest }
  return { ...done, sending: rest, ...(reply ? receivedOrganizerReply(state.organizerSelections, selected.shown, reply) : stale ? { organizer: null } : {}) }
}
