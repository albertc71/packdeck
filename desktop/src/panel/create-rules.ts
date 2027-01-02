// Pure rules for Create, Settings AI connections, long selectable lists, and Search or ask.
// Imports only browser-safe credential screening so root tests and formal checks run directly against it.
import { credentialIn } from "../../../src/credential-check.ts"
import type { SendRoute } from "./send-rule"

export type CreateJob = "build-skill" | "build-plugin" | "mix" | "check-pack" | "tidy" | "ask" | "unclear"
export type AiCreateJob = "build-skill" | "build-plugin" | "mix" | "tidy" | "ask"
export type LineRouteJob = CreateJob | "revise"
export type SharedRequestKind = LineRouteJob | "build" | "fix" | "security" | "compatibility"

export type CreateExample = { job: Exclude<CreateJob, "unclear">; text: string }

// One example from each of the six jobs Create handles.
export const CREATE_EXAMPLES: readonly CreateExample[] = [
  { job: "build-skill", text: "Try: make a skill that writes release notes" },
  { job: "build-plugin", text: "Try: build a plugin for code review and tests" },
  { job: "mix", text: "Try: mix a profile from Daily and Review" },
  { job: "check-pack", text: "Try: github.com/example-labs/review-kit" },
  { job: "tidy", text: "Try: tidy my skills and suggest tags" },
  { job: "ask", text: "Try: which skills help me write?" },
]

// Returns an example index distinct from the previous one so each open shows a fresh example.
export function nextCreateExample(previousIndex: number): number {
  if (CREATE_EXAMPLES.length <= 1) return 0
  if (previousIndex < 0 || previousIndex >= CREATE_EXAMPLES.length) return 0
  return (previousIndex + 1) % CREATE_EXAMPLES.length
}

const LOCAL_FOLDER_RE = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/])/
const FULL_LINK_RE = /^(?:https?:\/\/\S+|(?:www\.)?(?:github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)\/[^\s/]+\/[^\s/]+(?:\/\S*)?|file:\/\/\S+)$/i
const LINK_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//i
const PREFIX_CHECK_RE = /^(?:check|review|inspect|import|add(?:\s+pack)?|open)\s+(?:the\s+)?(?:pack|link|repo|repository|folder)?\s*(.+)$/i
const POLITE_LEAD_RE = /^(?:(?:(?:can|could|would)\s+you|please)\b[\s,]*)+/i

function stripPoliteOpening(text: string): string {
  const polite = POLITE_LEAD_RE.test(text)
  const stripped = polite ? text.replace(POLITE_LEAD_RE, "").trim() : text
  return polite && stripped.endsWith("?") ? stripped.slice(0, -1).trim() : stripped
}

function normalizeCheckLink(candidate: string): string {
  return LINK_SCHEME_RE.test(candidate) ? candidate : `https://${candidate}`
}

export function extractCheckSource(raw: string): { source: string; sourceKind: "link" | "folder" } | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes("\n")) return null
  const body = stripPoliteOpening(trimmed)
  if (!body) return null
  if (LOCAL_FOLDER_RE.test(body)) return { source: body, sourceKind: "folder" }
  if (FULL_LINK_RE.test(body)) return { source: normalizeCheckLink(body), sourceKind: "link" }
  const prefixed = PREFIX_CHECK_RE.exec(body)
  if (prefixed) {
    const candidate = prefixed[1].trim().replace(/^["'`<]|["'`>]$/g, "")
    if (LOCAL_FOLDER_RE.test(candidate)) return { source: candidate, sourceKind: "folder" }
    if (FULL_LINK_RE.test(candidate)) return { source: normalizeCheckLink(candidate), sourceKind: "link" }
  }
  return null
}

const TIDY_LEAD_RE = /^(?:tidy|organi[sz]e|auto[- ]?tag|suggest\s+tags?|tag\s+(?:my\s+)?skills?|find\s+duplicates?|clean\s+up\s+(?:(?:my|the)\s+)?(?:skills?|library)|sort\s+(?:(?:my|the)\s+)?(?:skills?|library)|check\s+(?:for\s+)?(?:duplicates?|drift))\b/i
const TIDY_RE = /\b(?:tidy(?:\s+(?:up\s+)?)?(?:(?:my|the)\s+)?(?:skills?|library)|organi[sz](?:e|ing)\s+(?:(?:my|the)\s+)?(?:skills?|library)|auto[- ]?tag|suggest\s+tags?|tag\s+(?:my\s+)?skills?|find\s+duplicates?|clean\s+up\s+(?:(?:my|the)\s+)?(?:skills?|library)|sort\s+(?:(?:my|the)\s+)?(?:skills?|library)|check\s+(?:for\s+)?(?:duplicates?|drift))\b|^\s*(?:tidy|organi[sz]e)\s*$/i
const MIX_LEAD_RE = /^(?:mix|combine|blend|merge)\b/i
const MIX_RE = /\b(?:mix(?:\s+(?:a|my|new|a\s+new))?\s+profiles?|combine\s+(?:my\s+)?profiles?|blend\s+profiles?|merge\s+profiles?|(?:new|make|build|create)\s+(?:a\s+)?profile\s+from)\b|^\s*mix\s+\S/i
const BUILD_TARGET_RE = /\b(?:make|build|create|write|generate|draft)\b(?:(?!\.\s|[?!])[\s\S])*?\b(plugins?|skills?)\b|^\s*(?:a\s+|new\s+)?(plugin|skill)\b|\bnew\s+(plugin|skill)\b/i
const ASK_LEAD_RE = /^(?:which|what|who|where|when|why|how|do\s+i|does|is|are|can\s+i|could\s+i|have\s+i|explain|compare|describe|list|show|find|look\s+in|search|tell\s+me)\b/i
const ASK_ABOUT_LIBRARY_RE = /\b(?:my\s+skills?|in\s+my\s+library|which\s+skills?|what\s+skills?|look\s+in\s+(?:mine|my\s+skills?))\b/i
const IMPERATIVE_BUILD_RE = /^(?:write|make|build|create|draft|generate|turn|convert|summari[sz]e|format|lint|audit|review|deploy|test|refactor|scaffold|extract|parse|translate|document|prepare|automate|enforce|validate|detect|fix|check|analyze|analyse|plan|verify|run|sync|track|monitor|clean|debug)\b/i

// Works out which of the six jobs the person asked for on this computer, returning "unclear" when unsure.
export function classifyCreateJob(raw: string): CreateJob {
  const text = raw.trim()
  if (!text) return "unclear"
  if (extractCheckSource(text)) return "check-pack"
  const body = stripPoliteOpening(text)
  if (!body) return "unclear"
  if (MIX_LEAD_RE.test(body) && MIX_RE.test(body)) return "mix"
  if (TIDY_LEAD_RE.test(body)) return "tidy"
  if (ASK_LEAD_RE.test(body) || body.endsWith("?")) return "ask"
  const buildMatch = BUILD_TARGET_RE.exec(body)
  if (buildMatch) {
    const kind = (buildMatch[1] ?? buildMatch[2] ?? buildMatch[3] ?? "").toLowerCase()
    return kind.startsWith("plugin") ? "build-plugin" : "build-skill"
  }
  if (MIX_RE.test(body)) return "mix"
  if (TIDY_RE.test(body)) return "tidy"
  if (ASK_ABOUT_LIBRARY_RE.test(body)) return "ask"
  const words = body.split(/\s+/).filter(Boolean)
  if (words.length >= 3 && IMPERATIVE_BUILD_RE.test(body)) return "build-skill"
  return "unclear"
}

export function allowedAgentsForJob(job: LineRouteJob, opts: { copied?: boolean } = {}): readonly string[] {
  if (job === "build-skill" || job === "build-plugin" || job === "mix") {
    return opts.copied ? ["codex", "grok", "claude"] : ["codex", "grok", "claude", "antigravity"]
  }
  if (job === "tidy" || job === "ask" || job === "revise") {
    return ["codex", "grok", "claude"]
  }
  return []
}

export function extraSharedForJob(job: SharedRequestKind, opts: { shareLibrary?: boolean; attachment?: boolean } = {}): string | null {
  if (job === "ask") {
    const parts: string[] = []
    if (opts.shareLibrary !== false) parts.push("your skill list")
    if (opts.attachment) parts.push("the attached skill")
    return parts.length ? parts.join(" and ") : null
  }
  if (job === "tidy") return "your skill list"
  if (job === "mix") return "your profile skills"
  if (job === "revise" || job === "fix" || job === "security" || job === "compatibility") return "the draft files"
  return null
}

// Disclosure prefix for a prepared request card (waiting build/mix, Fix, or AI security/compatibility review).
export function preparedLinePrefix(kind: string): string {
  const extra = extraSharedForJob(kind as SharedRequestKind)
  return extra ? `Ready to send this and ${extra} to ` : "Ready to send this to "
}

export type CreateRoute = SendRoute & { account?: string | null; signIn?: string | null; note?: string }

// The single picker used for the disclosure line, Send button, and actual send, so the AI named always matches the AI used.
export function pickEligibleRoute<R extends CreateRoute>(
  allowedAgents: readonly string[],
  routes: readonly R[] | null,
  preferredRoute = "",
  recentRoutes: readonly string[] = [],
): R | null {
  if (!routes || !allowedAgents.length) return null
  const ready = routes.filter((r) => r.state === "ready" && allowedAgents.includes(r.agent))
  if (!ready.length) return null
  if (preferredRoute) {
    const preferred = ready.find((r) => r.route === preferredRoute || r.agent === preferredRoute)
    if (preferred) return preferred
  }
  for (const recent of recentRoutes) {
    const match = ready.find((r) => r.route === recent || r.agent === recent)
    if (match) return match
  }
  return ready[0] ?? null
}

export function activeCreateRoute<R extends CreateRoute>(
  job: LineRouteJob,
  routes: readonly R[] | null,
  preferredRoute = "",
  recentRoutes: readonly string[] = [],
  opts: { copied?: boolean } = {},
): R | null {
  return pickEligibleRoute(allowedAgentsForJob(job, opts), routes, preferredRoute, recentRoutes)
}

export type SubmitInput = {
  text: string
  jobOverride?: Exclude<CreateJob, "unclear"> | null
  routes: readonly CreateRoute[] | null
  preferredRoute?: string
  recentRoutes?: readonly string[]
  composing?: boolean
  busy?: boolean
  sending?: boolean
  mixName?: string
  mixProfiles?: readonly string[]
  mixReady?: boolean
  targetAgentsCount?: number
  previewOpen?: boolean
  previewStale?: boolean
}

export type SubmitDecision =
  | { action: "ignore"; reason: "empty" | "composing" | "busy" | "sending" }
  | { action: "block"; reason: "credential" | "no-ai" | "no-agents" }
  | { action: "clarify"; reason: "unclear" }
  | { action: "mix-setup"; reason: "mix-needs-details" }
  | { action: "check-pack"; source: string; sourceKind: "link" | "folder" }
  | { action: "refresh"; reason: "preview-stale" }
  | { action: "send"; job: AiCreateJob; route: CreateRoute }

// Decides what pressing Enter in Create does. Never sends when a credential is found,
// when the job is unclear, when no eligible AI is connected, or while the shown request is stale.
export function createSubmitDecision(input: SubmitInput): SubmitDecision {
  if (input.composing) return { action: "ignore", reason: "composing" }
  if (input.busy) return { action: "ignore", reason: "busy" }
  if (input.sending) return { action: "ignore", reason: "sending" }
  const trimmed = input.text.trim()
  if (!trimmed) return { action: "ignore", reason: "empty" }

  if (credentialIn(input.text)) return { action: "block", reason: "credential" }

  const job: CreateJob = input.jobOverride ?? classifyCreateJob(input.text)
  if (job === "unclear") return { action: "clarify", reason: "unclear" }

  if (job === "check-pack") {
    const parsed = extractCheckSource(input.text) ?? { source: trimmed, sourceKind: LOCAL_FOLDER_RE.test(trimmed) ? "folder" as const : "link" as const }
    return { action: "check-pack", source: parsed.source, sourceKind: parsed.sourceKind }
  }

  if (job === "mix") {
    if (!input.mixReady || !input.mixName?.trim() || !(input.mixProfiles && input.mixProfiles.length > 0)) {
      return { action: "mix-setup", reason: "mix-needs-details" }
    }
  }

  if ((job === "build-skill" || job === "build-plugin") && input.targetAgentsCount === 0) {
    return { action: "block", reason: "no-agents" }
  }

  const route = activeCreateRoute(job, input.routes, input.preferredRoute, input.recentRoutes)
  if (!route) return { action: "block", reason: "no-ai" }

  if (input.previewOpen && input.previewStale) {
    return { action: "refresh", reason: "preview-stale" }
  }

  return { action: "send", job, route }
}

export type CreateLineState =
  | { kind: "empty" }
  | { kind: "no-ai-empty" }
  | { kind: "no-ai-typed"; canCopy: true }
  | { kind: "checking"; text: string }
  | { kind: "credential"; text: string }
  | { kind: "unclear"; text: string }
  | { kind: "local"; text: string }
  | { kind: "mix-setup"; text: string }
  | { kind: "no-agents"; text: string }
  | { kind: "ready"; route: CreateRoute; prefix: string; extra: string | null }

export function describeCreateLine(input: {
  text: string
  jobOverride?: Exclude<LineRouteJob, "unclear"> | null
  routes: readonly CreateRoute[] | null
  preferredRoute?: string
  recentRoutes?: readonly string[]
  mixReady?: boolean
  mixName?: string
  mixProfiles?: readonly string[]
  targetAgentsCount?: number
  shareLibrary?: boolean
  attachment?: boolean
  copied?: boolean
}): CreateLineState {
  const trimmed = input.text.trim()
  const routesLoaded = input.routes !== null
  const anyReady = Boolean(input.routes?.some((r) => r.state === "ready"))

  if (!trimmed) {
    if (routesLoaded && !anyReady) return { kind: "no-ai-empty" }
    return { kind: "empty" }
  }

  if (credentialIn(input.text)) {
    return { kind: "credential", text: "Take out the password or key to send." }
  }

  const job: LineRouteJob = input.jobOverride ?? classifyCreateJob(input.text)
  if (job === "unclear") {
    return { kind: "unclear", text: "Enter asks you one question first" }
  }
  if (job === "check-pack") {
    const parsed = extractCheckSource(input.text)
    const isFolder = parsed ? parsed.sourceKind === "folder" : LOCAL_FOLDER_RE.test(trimmed)
    return { kind: "local", text: isFolder ? "Enter checks this folder without AI" : "Enter checks this link without AI" }
  }
  if (job === "mix" && (!input.mixReady || !input.mixName?.trim() || !(input.mixProfiles && input.mixProfiles.length > 0))) {
    return { kind: "mix-setup", text: "Enter asks for a name and profiles first" }
  }
  if ((job === "build-skill" || job === "build-plugin") && input.targetAgentsCount === 0) {
    return { kind: "no-agents", text: "Choose at least one agent in Settings to send." }
  }

  if (!routesLoaded) {
    return { kind: "checking", text: "Checking connected AIs…" }
  }

  const route = activeCreateRoute(job, input.routes, input.preferredRoute, input.recentRoutes, { copied: input.copied })
  if (!route) {
    return { kind: "no-ai-typed", canCopy: true }
  }

  const extra = extraSharedForJob(job, { shareLibrary: input.shareLibrary, attachment: input.attachment })
  const prefix = extra ? `Enter sends this and ${extra} to ` : "Enter sends this to "
  return { kind: "ready", route, prefix, extra }
}

// A connected Codex or Grok Build account keeps showing Disconnect even when its route is paused in Plugins.
export type ConnectionAction = "disconnect" | "connect" | "none"

export function aiConnectionAction(route: { route: string; state: string; account: string | null }): ConnectionAction {
  const packdeckSignIn = route.route === "codex" || route.route === "grok"
  if (!packdeckSignIn) return "none"
  return route.state === "ready" || route.account !== null ? "disconnect" : "connect"
}

// Long selectable lists: show 5 rows first, search across every row, and Select all never approves code.
export type SelectableListItem = {
  id: string
  label: string
  detail?: string
  extra?: string
  searchable?: string
  requiresCodeApproval?: boolean
  disabled?: boolean
}

export type DraftChoiceLike = {
  code: string
  name?: string
  folder?: string
  kind?: string
  profile?: string
  requiresApproval?: boolean
  member?: { packId: string; skillName?: string; kind?: string }
}

// Converts draft choices into SelectableList items, locking any hook or tool server so Select all never approves code.
export function selectableRowsForChoices(
  choices: readonly DraftChoiceLike[],
  packLabel: (packId: string) => string = (id) => id,
): SelectableListItem[] {
  return choices.map((c) => {
    const kind = c.member?.kind ?? c.kind
    const requiresCodeApproval = Boolean(c.requiresApproval || kind === "hook" || kind === "mcp")
    if (c.member) {
      return {
        id: c.code,
        label: c.member.skillName ?? c.member.packId,
        detail: c.member.skillName ? `from ${packLabel(c.member.packId)}` : "whole pack",
        extra: c.profile || undefined,
        ...(requiresCodeApproval ? { requiresCodeApproval: true } : {}),
      }
    }
    return {
      id: c.code,
      label: c.name ?? c.code,
      detail: c.folder || undefined,
      ...(requiresCodeApproval ? { requiresCodeApproval: true } : {}),
    }
  })
}

export function visibleListItems<T extends SelectableListItem>(
  items: readonly T[],
  query: string,
  expanded: boolean,
  initialCount = 5,
): { matched: T[]; visible: T[]; hiddenCount: number } {
  const q = query.trim().toLowerCase()
  const matched = q
    ? items.filter((item) => `${item.label} ${item.detail ?? ""} ${item.extra ?? ""} ${item.searchable ?? ""}`.toLowerCase().includes(q))
    : [...items]
  const visible = expanded || q ? matched : matched.slice(0, initialCount)
  return { matched, visible, hiddenCount: Math.max(0, matched.length - visible.length) }
}

export function toggleSelectAll<T extends SelectableListItem>(
  items: readonly T[],
  selectedIds: readonly string[],
  visibleIds: readonly string[],
): string[] {
  const visibleSet = new Set(visibleIds)
  const eligible = items.filter((item) => visibleSet.has(item.id) && !item.requiresCodeApproval && !item.disabled)
  if (!eligible.length) return [...selectedIds]
  const selectedSet = new Set(selectedIds)
  const allEligibleSelected = eligible.every((item) => selectedSet.has(item.id))
  if (allEligibleSelected) {
    const eligibleSet = new Set(eligible.map((item) => item.id))
    return selectedIds.filter((id) => !eligibleSet.has(id))
  }
  const next = new Set(selectedIds)
  for (const item of eligible) next.add(item.id)
  return [...next]
}

// Palette "Ask" option: opens the typed words in Create with the request open for review and never auto-sends.
export type PaletteAskItem = {
  id: "action:ask-typed"
  title: string
  subtitle: string
  query: string
  autoSend: false
}

export function paletteAskAction(query: string, createEnabled: boolean): PaletteAskItem | null {
  if (!createEnabled) return null
  const trimmed = query.trim()
  if (!trimmed) return null
  return {
    id: "action:ask-typed",
    title: `Ask: “${trimmed}”`,
    subtitle: "Opens the request in Create to review before sending",
    query: trimmed,
    autoSend: false,
  }
}

// Joins the rendered request and the fixed five-line note added at sending so the person reads everything that leaves.
export function fullRequestText(requestText: string, sendNoteText?: string | null): string {
  const note = sendNoteText?.trim()
  if (!note) return requestText
  return `${requestText}\n\n${note}`
}

// Splits text into alternating plain and highlighted segments for rendering <mark> safely without raw HTML.
export function splitHighlightedWords(text: string, words: string): Array<{ text: string; mark: boolean }> {
  const needle = words.trim()
  if (!needle) return [{ text, mark: false }]
  const index = text.indexOf(needle)
  if (index === -1) return [{ text, mark: false }]
  const parts: Array<{ text: string; mark: boolean }> = []
  if (index > 0) parts.push({ text: text.slice(0, index), mark: false })
  parts.push({ text: text.slice(index, index + needle.length), mark: true })
  if (index + needle.length < text.length) parts.push({ text: text.slice(index + needle.length), mark: false })
  return parts
}
