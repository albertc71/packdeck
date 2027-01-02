import * as React from "react"
import { AgentContext, harnessIconKeyFromPackId, type AgentIdentity } from "@/components/harness-icons"
import type { DedupeReport } from "../../../src/dedupe"
import type { ActiveSend, SendOutcome, SendScope } from "../../../src/panel-requests.ts"
import type { PermissionAsk } from "../../../src/types.ts"
import type { AgentSwitch, SharedAgentSwitch } from "../../../src/agents.ts"
import { HARNESSES } from "../../../src/harness-registry"
import { createSnapshotHolder } from "../../../src/snapshot-parts"
import { joinNotices } from "./notice-rule"
import { flushSync } from "react-dom"

import { needsPreview, switchClashes } from "../../../src/profile-preview-rule"
import { buildCatalogSkills, count, findOpenHook, frontMatter, grokOnly, keptByLink, notesOf, packTitle, report, request, requestWithNotes, restorable, SAVED_COPY_PACK_ID, skillFile, type AgentSourceRead, type CatalogSkill, type Clash, type CommandSourceRead, type DraftSummary, type HarnessId, type HealthReport, type HookLeftOut, type HookRecord, type HookSharedReaders, type HookSourceRead, type InstalledSkill, type McpSourceRead, type PartItem, type Profile, type ProfileMemberKind, type Reload, type SkillDetails, type Snapshot, type TerminalTestTarget, type TrayCommand } from "./model"
import { buildSkillDuplicateMap, dedupeIssueCounts, hookTitle, type SkillDuplicateStatus } from "./hub-shared"
import { NO_FILTERS, type LibraryFilters } from "./library-model"
import { modRecords, type ModRecord } from "./mods-model"
import { clashVersions, contentsOf, desktopServer, homeNeeds, impactSwitches, skillSwitchedText, undoSwitches, type ProfileImpactRequest, type ProfileSwitch } from "./home-model"
import { agentUndoItem, commandUndoItem, hookUndoItem, mcpUndoItem, batchEntityUndo, resolveEntityUndo, switchesOneAgent, type EntityUndoItem, type SkillBatchUndoTarget } from "./undo-model"
import { covers, type Health } from "./health-needs"
import { indexSkillSwitches } from "./skill-switches"
import type { StagedSet } from "./staged-sets"
import type { AgentStep } from "./parts"
import type { SendRoute } from "./send-rule"
import { nextCreateExample, type CreateJob } from "./create-rules"
import { finishOrganizerSend, organizerBatch, type OrganizerReply, type OrganizerRequest, type OrganizerSelections, type TagPick } from "./organizer-review"

export type View = "profiles" | "skills" | "loadout" | "studio" | "live" | "plugins" | "settings"
export type SettingsPage = null | "agents" | "packs" | "connections" | "advanced"

export type CreateSession = {
  text: string
  jobOverride: Exclude<CreateJob, "unclear"> | null
  jobOverrideText: string | null
  askClarify: boolean
  mixSetupOpen: boolean
  mixReady: boolean
  mixName: string
  mixProfiles: string[]
  requestOpen: boolean
  manualPasteOpen: boolean
  manualCopyFailed: boolean
  copiedSha256: string | null
  pastedReply: string
  stagedDraftId: string | null
  stagedDraftKey: string
  exampleIndex: number
}

function mcpPreviewFromRecord(mcp: McpSourceRead["mcp"]): McpSourceRead {
  const preview: Record<string, unknown> = {
    name: mcp.name,
    transport: mcp.transport,
    ...(mcp.command !== undefined ? { command: mcp.command } : {}),
    ...(mcp.args !== undefined ? { args: mcp.args } : {}),
    ...(mcp.url !== undefined ? { url: mcp.url } : {}),
    ...(mcp.host ? { host: mcp.host } : {}),
    ...(mcp.env ? { env: mcp.env } : {}),
    ...(mcp.headers ? { headers: mcp.headers } : {}),
  }
  return { mcp, content: JSON.stringify({ [mcp.name]: preview }, null, 2) + "\n" }
}
// What Create's composer starts: a build, a review of a link or folder, or a mix of profiles.
export type Compose = "build-skill" | "build-plugin" | "review" | "mix" | "organize" | "ask" | "plan"

// The check at launch locks every write as a running action does, but it is no dialog's own work, so it holds none open.
export const acting = (state: State) => state.busy && !state.unchecked
// Whether a part of the app is switched on in Plugins (or in Settings for the default-off Loadout view).
export const viewOn = (data: { pluginsOff?: string[]; loadoutView?: "on" | "off" } | null | undefined, name: string) =>
  name === "loadout" ? data?.loadoutView === "on" : !data?.pluginsOff?.includes(`view:${name}`)
// The view on screen, which the header, sidebar and body all follow. A view switched off gives way to Plugins, where it
// can be switched on (except Loadout, which lives in Settings and falls back to Profiles).
export const shownView = (state: { view: View; data: { pluginsOff?: string[]; loadoutView?: "on" | "off" } | null }): View =>
  viewOn(state.data, state.view)
    ? state.view
    : state.view === "loadout"
      ? "profiles"
      : "plugins"
export type HubTab = "skills" | "hooks" | "agents" | "mcp" | "commands" | "native-plugins" | "instructions"
export type SkillsMode = "packs" | "all"
export type SkillsLayout = "grid" | "list" | "matrix"
export type ReaderTarget =
  | { kind?: "skill"; pack: string; skill: string; studioKey?: string; relativePath?: string; from: View; key?: string; draft?: string }
  | { kind: "hook"; hookId: string; from: View; key?: string }
  | { kind: "agent"; agentId: string; from: View; key?: string }
  | { kind: "mcp"; mcpId: string; section?: "config"; from: View; key?: string }
  | { kind: "command"; commandId: string; from: View; key?: string }
  | { kind: "mod"; modId: string; from: View; key?: string }
// The mods the last read found, and what it could not look into.
export type ModsRead = { list: ModRecord[]; unseen: string[]; error: string }
export type LinkedSkillOff = { pack: string; path: string; name: string; harness?: HarnessId | "all"; reason: string; warning: string }
// A switch for one agent that changed nothing yet, since the engine named other agents that read the same thing.
export type SharedSwitch = {
  kind: "hook" | "subagent"
  enabled: boolean
  requestedHarness: HarnessId
  items: HookSharedReaders[]
  leftOut?: HookLeftOut[]
  batch?: {
    targets: Array<{ id: string; enabled: boolean; harness?: HarnessId }>
  }
  readersChanged?: boolean
}
// How long Undo stays, and the longest a held one stays once let go.
export const UNDO_MS = 6000
export const HEALTH_SETTLE_MS = 1000
// Home leaves out folders named across the Library tabs, unlike skill folders named only on Skills.
const namedFolders = (unopened: Snapshot["unopenedFolders"] = []) =>
  unopened.filter((folder) => folder.agentFolder || folder.subagentFolder || folder.hookFolder || folder.commandFolder || folder.pluginFolder || folder.profilePlugin).map((folder) => folder.path)
// The opposite switch goes through the same actions as any switch, so it meets the same preview and refusals.
// until is set once the switch is done, so a message drawn again keeps the time it had left.
export type Undo = {
  text: string
  until?: number
  back?:
    | { profiles: ProfileSwitch[] }
    | { skill: { pack: string; name: string; relativePath?: string; installed: boolean }; enabled: boolean }
    | { entities: EntityUndoItem[] }
    | { skillsBatch: SkillBatchUndoTarget }
}
export type State = {
  data: Snapshot | null
  // data is the library from the last launch, whose files this one has not checked yet.
  unchecked: boolean
  view: View
  hubTab: HubTab
  drafts: DraftSummary[]
  thread: string
  compose: Compose
  skillsMode: SkillsMode
  skillsLayout: SkillsLayout
  selected: string
  target: string
  // What narrows the Library's list. They last while one type is open; another type has other tags and events.
  filters: LibraryFilters
  filtersOpen: boolean
  // These stay as chosen when another type is opened.
  onlyOn: boolean
  picking: boolean
  // The profile whose page sent the person here to add things to it.
  addTo: string
  showDetails: boolean
  // How many plugins and instruction files the agents have, once read; the rest of the Library is in the snapshot.
  typeCounts: { generation: number; plugins: number | null; instructions: number | null } | null
  // Read once a screen that lists mods is open; null until the first answer.
  mods: ModsRead | null
  // The mods the open Plugins list shows, so the panel of one of them needs no read of its own.
  pluginMods: ModRecord[]
  // The pack whose heading the Library scrolls to next, set by a control that names one pack.
  packAim: string
  parts: PartItem[]
  partsError: string
  selectedKeys: string[]
  paletteOpen: boolean
  addOpen: boolean
  addThread: string
  captureProfileOpen: boolean
  customRootInput: string
  loadoutWorkspace: string
  create: boolean
  name: string
  error: string
  notice: string
  reload: Reload[]
  busy: boolean
  activity: string
  readerRefreshing: boolean
  confirmPack: string
  confirmOff: "skills" | "profiles" | LinkedSkillOff | null
  sharedSwitch: SharedSwitch | null
  profileImpact: ProfileImpactRequest | null
  focusConnections: boolean
  focusAgents: boolean
  focusCreateAi: boolean
  settingsPage: SettingsPage
  createAi: string
  createAgentsExcluded: string[]
  createSession: CreateSession
  draftFollowUps: Record<string, string>
  openThreadRequest: boolean
  // Home's Review waits here until the Plugins view has drawn the change card.
  focusStaged: boolean
  // The sets a coding agent staged, for Home's row and the change card: null until first read.
  staged: StagedSet[] | null
  stagedError: string
  // The profile whose own page is open on Home, or none for the profiles themselves.
  profileOpen: string
  // The pack whose list waiting for a yes is open on Home, or none.
  packReview: string
  // What the last switch did, shown at the bottom for a few seconds with the switches that take it back.
  undo: Undo | null
  // The copies the last change left alone on purpose, which Home folds away.
  skipped: string[]
  // The profile the first minute just saved and turned on, until its last screen is done with.
  firstDone: { name: string; skills: string[] } | null
  restoreOpen: boolean
  // What the doctor's report and the blind spots say, or why they could not be read; both empty until the first answer.
  health: Health
  // The refusals a screen or dialog is showing itself. A screen can show two at once: why its reading failed, and why
  // the last press was refused.
  refusalsShown: string[]
  fingerprints: unknown
  // What the panel beside the list holds, or the draft whose files a dialog shows.
  reader: ReaderTarget | null
  readerError: string
  // Why the last change pressed in the panel was refused. Each opening of the panel makes a new reader object, so keeping
  // it here stops the reason from showing on an item opened later.
  refusedChange: { reader: ReaderTarget; reason: string } | null
  files: string[]
  file: string
  text: string | null
  skillDetails: SkillDetails | null
  hookRead: HookSourceRead | null
  // The open hook as last seen, in a hook list or a source read. It outlives a refused read, because a script edit
  // rotates the hook's ID and this record is then all that ties the open hook to its new one.
  openHook: HookRecord | null
  agentRead: AgentSourceRead | null
  mcpRead: McpSourceRead | null
  commandRead: CommandSourceRead | null
  // Quick-launch "Test in terminal" dialog target (keeps Inspector open when opened from inside it).
  terminalTarget: TerminalTestTarget | null
  lastTerminalCwd: string
  // Each agent's route as the engine last reported it; null until the first check answers.
  routes: Route[] | null
  routesError: string
  // The Sends running now, by draft: a Send runs beside other work, so it keeps its own state, not the busy flag.
  sending: Record<string, Sending>
  revealSend?: string
  // How each draft's newest Send ended, for the card that sent it: whether the reply was checked, or why not.
  sent: Record<string, SentOutcome>
  // A Codex or Grok Build sign-in in progress, kept here so leaving Settings keeps its link, code and Cancel. event is
  // null until the engine answers with the link or code.
  signIn: SignIn | null
  // The Improve or Fork the engine refused with its default name, so the reader can offer another name.
  copyFailed: { pack: string; skill: string; studioKey?: string; relativePath?: string; mode: "improve" | "fork" } | null
  // The Library Organizer's request, reply and ticked tags, kept here so leaving Create keeps them and a Send that
  // finishes meanwhile still lands.
  organizer: { shown: OrganizerRequest; reply: OrganizerReply | null; picked: TagPick[] } | null
  organizerSelections: OrganizerSelections
  ask: AskState
  // Ask Packdeck: its conversation and request, kept here so closing the dock or leaving Create keeps them, and
  // whether the dock is open beside the view.
  plan: PlanState
  askDock: boolean
  routeHistory: RouteUse[] | null
}

export type AskMessage = { role: "you" | "ai"; at: number; text: string; route?: string; suggestions?: Array<{ id: string; name: string; harness: HarnessId; location?: string; decision?: "switch-off" | "keep" | "unconfirmed" }> }
export type AskConversation = { id: string; title: string; leftOut?: number; messages: AskMessage[] }
type RouteUse = { at: number; route: string }
type AskSummary = { id: string; title: string; updatedAt: number; messages: number; kind?: "plan" }
export type AskRequest = { sha256: string; bytes: number; history: number; dropped: number; library: number; sendable: string[]; sendSystem?: { version: number; text: string }; sendNote?: { version: number; text: string }; prompt: { id: string; version: number; text: string }; shared: { path: string; bytes: number }[]; omitted: { path: string; reason: string }[] }
type AskState = { current: AskConversation | null; list: AskSummary[]; text: string; library: boolean; attachment: string; shown: AskRequest | null; pasted: string; refused: string }

export type ChangeOperation =
  | { op: "add"; id: string; draft?: string; manifest?: { name: string } }
  | { op: "remove"; id: string }
  | { op: "switch"; id: string; enabled: boolean }
  | { op: "set"; id: string; key: string; value: string | null }
  | { op: "add-member"; profile: string; pack: string; skill?: string; relativePath?: string }
  | { op: "remove-member"; profile: string; pack: string; skill?: string }
export type ChangeSet = { title?: string; operations: ChangeOperation[] }
// What the plugin list's check says about a set; digest names exactly what was checked, and Apply binds to it.
export type Checked = { ok: boolean; prepared?: ChangeSet; steps: Array<{ op: ChangeOperation; text: string; agent?: AgentStep }>; refusals: Array<{ n: number; text: string }>; dependents: Array<{ id: string; heldBy: string[] }>; note?: string; touchesSettings: boolean; destinations?: Array<{ n: number; agents: string[]; files: string[] }>; digest: string; scope?: string; clashes?: Clash[] }
export type PlanRecord = {
  set: ChangeSet
  checked: { ok: boolean; steps: string[]; refusals: Array<{ n: number; text: string }>; note?: string; touchesSettings: boolean }
  decision?: "applied" | "discarded" | "undone" | "unconfirmed"
  history?: string
}
export type PlanMessage = { role: "you" | "ai"; at: number; text: string; route?: string; reply?: string; plan?: PlanRecord }
export type PlanConversation = { id: string; title: string; leftOut?: number; kind?: "plan"; messages: PlanMessage[] }
export type PlanRequest = { sha256: string; bytes: number; history: number; dropped: number; plugins: number; leftOut: number; sendable: string[]; sendSystem?: { version: number; text: string }; sendNote?: { version: number; text: string }; prompt: { id: string; version: number; text: string } }
type PlanState = { current: PlanConversation | null; list: AskSummary[]; text: string; shown: PlanRequest | null; pasted: string; refused: string }
type SendTarget = Pick<ActiveSend, "send" | "target" | "scope" | "request" | "label" | "organizer">
type OrganizerSendResult = { reply: OrganizerReply; warning?: string }

export type Route = SendRoute & { account: string | null; signIn: string | null; note: string }
export type Sending = { send: string; request: string; kind: string; label: string; model: string | null; startedAt: number; cancelling: boolean; stage: "starting" | "waiting" | "checking" | null
  // What the route has written so far, shown while the Send runs; end is where the next status read starts.
  reply: string; thinking: string; end: { reply: number; thinking: number }
  // The question the Send's agent waits for the person to answer.
  permission: (PermissionAsk & { number: number }) | null }
export type SentOutcome = { request: string; label: string; checked: boolean; text: string }
export type SignIn = {
  route: string; label: string; session: string | null; portBusy: boolean; cancelling: boolean
  event: null | { event: "link"; url: string; paste: boolean } | { event: "device-code"; url: string; code: string; expiresIn: number }
}

const emptyCreateSession = (exampleIndex = 0): CreateSession => ({
  text: "",
  jobOverride: null,
  jobOverrideText: null,
  askClarify: false,
  mixSetupOpen: false,
  mixReady: false,
  mixName: "",
  mixProfiles: [],
  requestOpen: false,
  manualPasteOpen: false,
  manualCopyFailed: false,
  copiedSha256: null,
  pastedReply: "",
  stagedDraftId: null,
  stagedDraftKey: "",
  exampleIndex,
})

// The panel counts as busy until its first snapshot arrives.
const initial: State = {
  data: null, unchecked: false, view: "profiles", hubTab: "skills", drafts: [], thread: "", compose: "build-skill", skillsMode: "all", skillsLayout: "list",
  selected: "", target: "",
  filters: NO_FILTERS, filtersOpen: false, onlyOn: false, picking: false, addTo: "", typeCounts: null, mods: null, pluginMods: [], showDetails: false, packAim: "",
  parts: [],
  partsError: "",
  selectedKeys: [], paletteOpen: false, addOpen: false, addThread: "", captureProfileOpen: false, customRootInput: "", loadoutWorkspace: "",
  create: false,
  name: "", error: "", notice: "", reload: [], busy: true, activity: "", readerRefreshing: false, confirmPack: "", confirmOff: null, sharedSwitch: null, profileImpact: null, focusConnections: false, focusAgents: false, focusCreateAi: false, settingsPage: null, createAi: "", createAgentsExcluded: [], createSession: emptyCreateSession(0), draftFollowUps: {}, openThreadRequest: false, focusStaged: false, staged: null, stagedError: "",
  profileOpen: "", packReview: "", undo: null, skipped: [], firstDone: null, restoreOpen: false, health: { report: null, error: "" }, refusalsShown: [],
  fingerprints: null, reader: null, readerError: "", refusedChange: null, files: [], file: "", text: null, skillDetails: null, hookRead: null, openHook: null, agentRead: null, mcpRead: null, commandRead: null,
  terminalTarget: null, lastTerminalCwd: "",
  routes: null, routesError: "", sending: {}, sent: {}, signIn: null, copyFailed: null, organizer: null, organizerSelections: {},
  ask: { current: null, list: [], text: "", library: true, attachment: "", shown: null, pasted: "", refused: "" }, routeHistory: null,
  plan: { current: null, list: [], text: "", shown: null, pasted: "", refused: "" }, askDock: false,
}

const SHOW_DETAILS_KEY = "packdeck-show-details"
const CREATE_AI_KEY = "packdeck-create-ai"
const CREATE_AGENTS_EXCLUDED_KEY = "packdeck-create-agents-excluded"
function savedShowDetails() {
  try { return localStorage.getItem(SHOW_DETAILS_KEY) === "on" } catch { return false }
}
function savedCreateAi() {
  try { return localStorage.getItem(CREATE_AI_KEY) ?? "" } catch { return "" }
}
function savedCreateAgentsExcluded(): string[] {
  try {
    const raw = localStorage.getItem(CREATE_AGENTS_EXCLUDED_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []
  } catch { return [] }
}

// Ends Select several. The profile it was picking for goes with it, so the next selection offers every profile again.
export const NOT_PICKING: Pick<State, "selectedKeys" | "picking" | "addTo"> = { selectedKeys: [], picking: false, addTo: "" }

const openType = (s: State, hubTab: HubTab): Partial<State> =>
  hubTab === s.hubTab ? {} : { hubTab, selectedKeys: [], filters: NO_FILTERS, filtersOpen: false }

function createTextStore() {
  let text = ""
  const listeners = new Set<() => void>()
  return {
    get: () => text,
    set: (next: string) => { text = next; for (const listener of listeners) listener() },
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
}

type Patch = Partial<State> | ((state: State) => Partial<State>)

type SkillSource = { pack: string; skill: string; studioKey?: string; relativePath?: string }

type FirstRead = { files: string[]; file: string; text: string; skillDetails?: SkillDetails; readerError: string }

// A first file that cannot be read is part of the answer, not a failure of it, so the list it stands in is kept and the
// other files can still be opened.
async function readFirst(files: string[], file: string, load: () => Promise<{ text?: string; skillDetails?: SkillDetails }>): Promise<FirstRead> {
  if (!file) return { files, file, text: "", readerError: "" }
  try {
    const { text, skillDetails } = await load()
    return { files, file, text: text ?? "", skillDetails, readerError: "" }
  } catch (error) {
    return { files, file, text: "", readerError: (error as Error)?.message || String(error) }
  }
}

async function readSkill(source: SkillSource): Promise<FirstRead> {
  const { files } = await request("packdeck.read", source) as { files: string[] }
  const file = files.includes("SKILL.md") ? "SKILL.md" : files[0] ?? ""
  return readFirst(files, file, () => request("packdeck.read", { ...source, file }))
}

type DescriptionRequest = { pack: string; studioKey?: string; skill: string; relativePath?: string }

// Installed skills can share a name within a pack. Keep the cache and listeners scoped to the file.
function descriptionKey({ pack, skill, relativePath, studioKey }: DescriptionRequest) {
  return JSON.stringify([pack, skill, relativePath, studioKey])
}

export function profileImpactScopeKey(profile: Profile | undefined): string {
  if (!profile) return ""
  return JSON.stringify(profile.members.map((m) => [m.kind ?? "skill", m.packId, m.skillName ?? "", m.relativePath ?? "", m.memberId ?? ""]).sort())
}

export function markProfileImpactSeen(name: string, profile: Profile | undefined) {
  try {
    localStorage.setItem("packdeck-profile-impact-seen", "yes")
    const raw = localStorage.getItem("packdeck-profile-impact-scopes")
    const scopes = raw ? (JSON.parse(raw) as Record<string, string>) : {}
    scopes[name] = profileImpactScopeKey(profile)
    localStorage.setItem("packdeck-profile-impact-scopes", JSON.stringify(scopes))
  } catch { /* Without persistent storage, keep showing the preview. */ }
}

function hasConfirmedProfileScope(name: string, profile: Profile | undefined): boolean {
  try {
    if (localStorage.getItem("packdeck-profile-impact-seen") !== "yes") return false
    const raw = localStorage.getItem("packdeck-profile-impact-scopes")
    if (!raw) return false
    const scopes = JSON.parse(raw) as Record<string, string>
    return scopes[name] === profileImpactScopeKey(profile)
  } catch {
    return false
  }
}

function profileSwitchLabel(name: string, nextEnabled: boolean, data: Snapshot | null) {
  const off = new Set(data?.pluginsOff ?? [])
  const agents = HARNESSES
    .filter((h) => h.profile !== "none" && h.profile !== "installed-settings" && !off.has(`agent:${h.id}`))
    .map((h) => h.display)
  const list = agents.length > 1 ? `${agents.slice(0, -1).join(", ")} and ${agents.at(-1)}` : agents[0] ?? ""
  return `Switching ${name} ${nextEnabled ? "on" : "off"}${list ? ` for ${list}` : ""}`
}

// A set is applied only as it was just checked: the digest binds Apply to that check, and a refusal writes nothing.
export async function applyChecked(change: ChangeSet) {
  const checked = await request("packdeck.plugins.check", { set: change }) as Checked
  if (!checked.ok) throw new Error(checked.refusals.map((refusal) => refusal.text).join("; "))
  return await request("packdeck.plugins.apply", { set: checked.prepared ?? change, digest: checked.digest })
}

function usePanelState() {
  const [state, setState] = React.useState<State>(() => ({
    ...initial,
    showDetails: savedShowDetails(),
    createAi: savedCreateAi(),
    createAgentsExcluded: savedCreateAgentsExcluded(),
  }))
  // Kept outside React's state, so typing in the search box draws the Library alone, and leaving it keeps the words.
  const [librarySearch] = React.useState(createTextStore)
  const readSeq = React.useRef(0)
  const refreshSeq = React.useRef(0)
  // Every change is drawn before the event that made it returns, as the hand-built panel did: a button that opens a
  // form can be followed at once by one inside it, and a new list replaces the description queue before a read that
  // is already answering picks its next skill. set is never called while React renders or runs effects.
  const set = React.useCallback((patch: Patch) => flushSync(() => setState((s) => {
    const next = typeof patch === "function" ? patch(s) : patch
    if ("reader" in next && next.reader === null && s.reader !== null) {
      readSeq.current++
      refreshSeq.current++
      return { ...s, ...next, readerRefreshing: false }
    }
    return { ...s, ...next }
  })), [])
  // keep changes state without flushSync, which React refuses inside a layout effect; the change is drawn before paint.
  const keep = React.useCallback((patch: Partial<State>) => setState((s) => ({ ...s, ...patch })), [])
  const busy = React.useRef(false)

  // A skill's line is its front-matter description, which the snapshot does not carry. The panel keeps at most one
  // SKILL.md read in flight, only for skills on screen (the rows the Library has drawn, a profile's page, the versions
  // Home compares), and starts none while a foreground request runs, so background reads never queue ahead of what a
  // person asked for; a scroll, a filter or another screen replaces the waiting list. Refresh, Scan and Add can change a
  // pack's files: Refresh and Scan forget descriptions when they start, and Add forgets them once it succeeds, before
  // its new snapshot is applied. A reply to a read started before that is dropped. A failed read shows nothing.
  // Each answer redraws only the description cells that show it, not the panel (useDescription).
  const descriptions = React.useRef(new Map<string, string>())
  const listeners = React.useRef(new Map<string, Set<() => void>>())
  const subscribeDescriptions = React.useCallback((id: string, listener: () => void) => {
    const group = listeners.current.get(id) ?? new Set<() => void>()
    listeners.current.set(id, group)
    group.add(listener)
    return () => {
      group.delete(listener)
      if (!group.size) listeners.current.delete(id)
    }
  }, [])
  const reader = React.useRef({ wanted: [] as DescriptionRequest[], next: 0, reading: false, generation: 0 })
  const readDescription = React.useCallback(async () => {
    const r = reader.current
    // A skill whose read was in flight when its pack was queued again is skipped once its answer is in.
    if (r.reading || busy.current) return
    while (r.next < r.wanted.length && descriptions.current.has(descriptionKey(r.wanted[r.next]))) r.next++
    if (r.next === r.wanted.length) return
    const { pack, skill, relativePath, studioKey } = r.wanted[r.next++], at = r.generation
    r.reading = true
    let description = ""
    try { description = frontMatter((await request("packdeck.read", { pack, skill, studioKey, ...(relativePath ? { relativePath } : {}), file: "SKILL.md" }))?.text ?? "").description } catch {}
    // A read started before descriptions were last forgotten is stale, so its skill stays unread and is read afresh.
    if (at === r.generation) {
      const id = descriptionKey({ pack, skill, relativePath, studioKey })
      descriptions.current.set(id, description)
      const group = listeners.current.get(id)
      if (group) flushSync(() => group.forEach((listener) => listener()))
    }
    r.reading = false
    void readDescription()
  }, [])
  const wantMany = React.useCallback((items: DescriptionRequest[]) => {
    reader.current.wanted = items
    reader.current.next = 0
    void readDescription()
  }, [readDescription])
  // Screens that show descriptions ask for them again when the generation moves on.
  const [generation, setGeneration] = React.useState(0)
  const forgetDescriptions = React.useCallback(() => {
    descriptions.current.clear()
    const next = ++reader.current.generation
    flushSync(() => {
      setGeneration(next)
      for (const group of listeners.current.values()) group.forEach((listener) => listener())
    })
  }, [])

  // A button that a request disables loses keyboard focus; once the request ends, focus goes back to it, or to the
  // control that replaced it (the same data-focus-key).
  const focus = React.useRef<{ node: Element | null; key: string | null; orHeading?: boolean } | null>(null)
  const readerTrigger = React.useRef<typeof focus.current>(null)
  const currentReader = React.useRef<State["reader"]>(state.reader)
  currentReader.current = state.reader
  const currentOpenHook = React.useRef<State["openHook"]>(state.openHook)
  currentOpenHook.current = state.openHook
  const held = React.useRef(createSnapshotHolder<Snapshot>())
  // Every answer is taken in, even one a caller then drops, so the next is asked for from the newest version held.
  const requestSnapshot = React.useCallback(async (): Promise<Snapshot> => {
    const current = held.current.take(await request("packdeck.snapshot", { since: held.current.since() }))
    if (current) return current
    const full = held.current.take(await request("packdeck.snapshot", { since: null }))
    if (!full) throw new Error("Packdeck could not read the whole library. Press Refresh to try again.")
    return full
  }, [])
  const hasSnapshot = React.useRef(false)
  hasSnapshot.current = state.data !== null
  const writeEpoch = React.useRef(0)
  const watchSeq = React.useRef(0)
  const watchNeedsDescForget = React.useRef(false)
  const watchPending = React.useRef(false)
  const watchInFlight = React.useRef(false)
  const watchTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const warnedWatch = React.useRef<string | null>(null)
  const readOpenInspectorPatch = React.useCallback(async (data: Snapshot | null | undefined, isCurrent: () => boolean): Promise<Partial<State>> => {
    const open = currentReader.current
    if (!open || !data) return {}
    if (open.kind === "hook") {
      const matched = findOpenHook(data.hooks ?? [], open.hookId, currentOpenHook.current)
      if (!matched) return isCurrent() && currentReader.current?.kind === "hook" && currentReader.current.hookId === open.hookId ? { hookRead: null, text: "" } : {}
      const hookRead = await request("packdeck.hooks.read", { id: matched.id }).catch(() => null) as HookSourceRead | null
      if (!isCurrent() || currentReader.current?.kind !== "hook" || currentReader.current.hookId !== open.hookId) return {}
      return hookRead
        ? { hookRead, openHook: hookRead.hook, text: hookRead.content, file: hookRead.hook.relativePath || hookRead.hook.sourceFile, readerError: "" }
        : { hookRead, openHook: matched }
    }
    if (open.kind === "agent") {
      const stillThere = (data.subagents ?? []).some((a) => a.id === open.agentId)
      if (!stillThere) return isCurrent() && currentReader.current?.kind === "agent" && currentReader.current.agentId === open.agentId ? { agentRead: null, text: "" } : {}
      const agentRead = await request("packdeck.agents.read", { id: open.agentId }).catch(() => null) as AgentSourceRead | null
      if (!isCurrent() || currentReader.current?.kind !== "agent" || currentReader.current.agentId !== open.agentId) return {}
      return agentRead
        ? { agentRead, text: agentRead.content, file: agentRead.agent.relativePath || agentRead.agent.sourceFile, readerError: "" }
        : { agentRead }
    }
    if (open.kind === "mcp") {
      const freshMcp = (data.mcpServers ?? []).find((m) => m.id === open.mcpId)
      if (!isCurrent() || currentReader.current?.kind !== "mcp" || currentReader.current.mcpId !== open.mcpId) return {}
      if (!freshMcp) return { mcpRead: null, text: "" }
      const mcpRead = mcpPreviewFromRecord(freshMcp)
      return { mcpRead, text: mcpRead.content, file: freshMcp.relativePath || freshMcp.sourceFile, readerError: "" }
    }
    if (open.kind === "command") {
      const stillThere = (data.commands ?? []).some((c) => c.id === open.commandId)
      if (!stillThere) return isCurrent() && currentReader.current?.kind === "command" && currentReader.current.commandId === open.commandId ? { commandRead: null, text: "" } : {}
      const commandRead = await request("packdeck.commands.read", { id: open.commandId }).catch(() => null) as CommandSourceRead | null
      if (!isCurrent() || currentReader.current?.kind !== "command" || currentReader.current.commandId !== open.commandId) return {}
      return commandRead
        ? { commandRead, text: commandRead.content, file: commandRead.command.relativePath || commandRead.command.sourceFile, readerError: "" }
        : { commandRead }
    }
    return {}
  }, [])
  const applySnapshotPatch = (s: State, patch: Partial<State>): State => {
    const nextData = patch.data
    const shouldResetHarness = (chosen: string) => {
      if (chosen === "all" || !nextData) return false
      const removed = s.data?.agents?.some(({ id }) => id === chosen) && !nextData.agents?.some(({ id }) => id === chosen)
      return Boolean(removed || nextData.pluginsOff?.includes(`agent:${chosen}`))
    }
    return {
      ...s,
      ...patch,
      ...(shouldResetHarness(s.filters.agent) ? { filters: { ...s.filters, agent: "all" } } : {}),
    }
  }
  const sendsRestored = React.useRef(false)
  const run = React.useCallback(async (
    action: () => unknown,
    activity = "Working…",
    undo?: Undo,
    undoText?: (data: Snapshot) => string,
    resolveUndo?: (value: unknown, data: Snapshot) => Undo | undefined,
    after?: (outcome: { value?: unknown; error?: unknown }) => Partial<State> | void,
  ) => {
    if (busy.current) return
    busy.current = true
    writeEpoch.current++
    refreshSeq.current++
    watchSeq.current++
    const active = document.activeElement
    focus.current = active && active !== document.body ? { node: active, key: active.getAttribute("data-focus-key") } : null
    // A change pressed in the panel is answered there. One pressed on a row beside it is not about the open item.
    const reader = active?.closest("[data-item-panel]") ? currentReader.current : null
    set({ busy: true, activity, readerRefreshing: false, error: "", notice: "", refusedChange: null, undo: null })
    // The action's notice and reload steps are kept even when the snapshot after it fails, as the action already ran.
    const done: Partial<State> = { busy: false, activity: "" }
    let restored: ActiveSend[] = []
    const failed = (reason: string) => {
      done.error = [done.error, reason].filter(Boolean).join("\n")
      if (reader) done.refusedChange = { reader, reason: done.error }
    }
    try {
      const value = await action()
      const result = report(value, state.data?.agents)
      const hasLeftovers = Boolean(value && typeof value === "object" && "leftovers" in value && (value as { leftovers?: unknown }).leftovers)
      done.notice = hasLeftovers ? "" : result.notice
      done.reload = result.reload
      done.skipped = result.skipped
      // Set by an action of two requests whose second was refused: the first stands, so its report counts too.
      const refusal = (value as { refusal?: string } | undefined)?.refusal
      if (refusal) failed(refusal)
      // A message with no Undo says only that all went well, so it stays away when the result names something that did not.
      if (undo && (undo.back || (!result.notice && !hasLeftovers && !refusal))) done.undo = { ...undo }
      // The snapshot asked for next is read after every change heard of so far, so it covers them.
      const heard = watchPending.current
      watchPending.current = false
      try {
        done.data = await requestSnapshot()
      } catch (error) {
        watchPending.current ||= heard
        throw error
      }
      if (heard && watchNeedsDescForget.current) {
        watchNeedsDescForget.current = false
        forgetDescriptions()
      }
      if (resolveUndo) done.undo = resolveUndo(value, done.data)
      else if (done.undo && undoText) done.undo.text = undoText(done.data)
      if (done.data?.partSummaries) {
        done.parts = done.data.partSummaries
        done.partsError = ""
      } else {
        try {
          done.parts = await request("packdeck.parts", { summary: true }) as PartItem[]
          done.partsError = ""
        } catch (err) {
          done.parts = []
          done.partsError = (err as Error)?.message || String(err)
        }
      }
      done.drafts = await request("packdeck.draft.list")
      if (!sendsRestored.current) {
        const listed = await request("packdeck.send.list")
        if (!Array.isArray(listed)) throw new Error("Packdeck could not read the running Sends.")
        restored = listed
        sendsRestored.current = true
        // A tray command takes precedence over opening a running Send on its own.
        await trayPendingReady.current
      }
      Object.assign(done, await readOpenInspectorPatch(done.data, () => true))
      if (after) Object.assign(done, after({ value }) ?? {})
    } catch (error) {
      failed((error as Error)?.message || String(error))
      if (after) Object.assign(done, after({ error }) ?? {})
    } finally {
      // Show plugin recovery notes and lock-release warnings beside the action's own notice.
      const said = window.packdeckNotes?.() ?? []
      if (said.length) done.notice = [done.notice ?? "", ...said].filter(Boolean).join("\n")
      if (done.undo) done.undo = { ...done.undo, until: Date.now() + UNDO_MS }
      busy.current = false
      const attached = mounted.current && restored.length ? attachRunningSendsRef.current(restored) : null
      // A notice a background read added while the action ran is kept beside the action's own.
      set((s) => {
        // Merge against the current list so a dismissal during the request still takes effect.
        const pending = new Map(s.reload.map((step) => [step.agent, step]))
        for (const step of done.reload ?? []) pending.set(step.agent, step)
        const nextData = done.data ?? s.data
        const nextDrafts = done.drafts ?? s.drafts
        const sending = attached ? { ...s.sending, ...attached } : s.sending
        const nav = restored.length && deferredTrayCommands.current.length === 0 && s.view === "profiles" && !s.profileOpen && !s.packReview && !s.confirmOff && !s.sharedSwitch && !s.profileImpact && !s.reader
          ? initialSendViewPatch(restored, nextData, nextDrafts, s)
          : {}
        return applySnapshotPatch(s, {
          // A library from the last launch never outlives the check: without a fresh one it goes, before anything unlocks.
          ...(s.unchecked ? { unchecked: false, ...(done.data ? {} : { data: null, parts: [] }) } : {}),
          ...done,
          ...nav,
          sending,
          reload: [...pending.values()],
          notice: joinNotices(done.notice, s.notice),
        })
      })
      if (watchPending.current) {
        watchPending.current = false
        scheduleWatchRefreshRef.current()
      }
    }
  }, [set, state.data, readOpenInspectorPatch, requestSnapshot, forgetDescriptions])
  // The engine takes every snapshot it answers as shown and stays quiet about changes that one holds, so a snapshot
  // dropped unshown is asked for again.
  const readAgain = React.useCallback(() => {
    watchPending.current = true
    if (!busy.current && !watchInFlight.current) scheduleWatchRefreshRef.current()
  }, [])
  // The library from the last launch, drawn while the first check runs. Busy keeps its switches locked, and it is never
  // given to the snapshot holder, so the check asks for the whole library.
  const showLastLibrary = React.useCallback(async () => {
    try {
      const text = await window.packdeckLastLibrary?.()
      if (!text || !busy.current || hasSnapshot.current) return
      const data = JSON.parse(text) as Snapshot
      set({ data, unchecked: true, parts: data.partSummaries ?? [] })
    } catch { /* The loading screen stays until the check ends. */ }
  }, [set])
  // Reader requests stay outside the write lock and never mix with a running write. When idle, opening the inspector
  // refreshes snapshot/drafts after showing the file so outside CLI switches are picked up before an inspector write;
  // writeEpoch and refreshSeq drop superseded, closed, or mid-write refreshes without dispatching wasted IPCs.
  const read = React.useCallback((start: Partial<State>, load: () => Promise<{ files?: string[]; file?: string; text: string; skillDetails?: SkillDetails; readerError?: string }>, refreshWhenIdle = false) => {
    const seq = ++readSeq.current
    const shouldRefresh = refreshWhenIdle && !busy.current
    const rSeq = shouldRefresh ? ++refreshSeq.current : refreshSeq.current
    const epoch = writeEpoch.current
    set({ ...start, text: null, skillDetails: null, readerError: "", ...(shouldRefresh ? { readerRefreshing: true } : {}) })
    // No snapshot follows a failed read: one can leave out a skill whose SKILL.md is a dead link, and then the files
    // beside it no longer open.
    const failed = (message: string, list: Partial<State> = {}) => set({
      ...list,
      readerError: message,
      text: "",
      ...(shouldRefresh && refreshSeq.current === rSeq ? { readerRefreshing: false } : {}),
    })
    void load().then(
      async (result) => {
        if (readSeq.current !== seq) {
          if (shouldRefresh && refreshSeq.current === rSeq) set({ readerRefreshing: false })
          return
        }
        const list = {
          ...(result.files !== undefined ? { files: result.files } : {}),
          ...(result.file !== undefined ? { file: result.file } : {}),
        }
        if (result.readerError) return failed(result.readerError, list)
        set({ ...list, text: result.text, skillDetails: result.skillDetails ?? null, readerError: "" })
        if (!shouldRefresh) return
        if (busy.current || writeEpoch.current !== epoch || refreshSeq.current !== rSeq) return
        try {
          const data = await requestSnapshot()
          if (busy.current || writeEpoch.current !== epoch || refreshSeq.current !== rSeq) return readAgain()
          const drafts = await request("packdeck.draft.list")
          if (busy.current || writeEpoch.current !== epoch || refreshSeq.current !== rSeq) return readAgain()
          set({ data, ...(data.partSummaries ? { parts: data.partSummaries, partsError: "" } : {}), drafts, readerRefreshing: false })
        } catch (error) {
          if (busy.current || writeEpoch.current !== epoch || refreshSeq.current !== rSeq) return
          set({ error: (error as Error)?.message || String(error), readerRefreshing: false })
        }
      },
      (error) => {
        if (readSeq.current !== seq) {
          if (shouldRefresh && refreshSeq.current === rSeq) set({ readerRefreshing: false })
          return
        }
        failed((error as Error)?.message || String(error))
      },
    )
  }, [set, requestSnapshot, readAgain])
  React.useLayoutEffect(() => {
    if (state.busy || !focus.current) return
    const { node, key, orHeading } = focus.current
    focus.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const target = node?.isConnected ? node : (key && [...document.querySelectorAll("[data-focus-key]")].find((n) => n.getAttribute("data-focus-key") === key))
      || (orHeading ? document.querySelector("#content h1[tabindex]") : null)
    if (target instanceof HTMLElement && !target.matches(":disabled")) target.focus({ preventScroll: true })
  })
  const scheduleWatchRefreshRef = React.useRef<() => void>(() => undefined)
  const runWatchRefresh = React.useCallback(async () => {
    if (!hasSnapshot.current || busy.current || watchInFlight.current) {
      if (hasSnapshot.current && (busy.current || watchInFlight.current)) watchPending.current = true
      return
    }
    // Nobody sees a hidden window, so its changes wait for one refresh when it shows.
    if (document.hidden) {
      watchPending.current = true
      return
    }
    watchInFlight.current = true
    watchPending.current = false
    const wSeq = ++watchSeq.current
    const epoch = writeEpoch.current
    const stillValid = () => !busy.current && writeEpoch.current === epoch && watchSeq.current === wSeq
    try {
      const shouldForget = watchNeedsDescForget.current
      const data = await requestSnapshot()
      if (!stillValid()) return readAgain()
      const drafts = await request("packdeck.draft.list") as DraftSummary[]
      if (!stillValid()) return readAgain()
      const inspectorPatch = await readOpenInspectorPatch(data, stillValid)
      if (!stillValid()) return readAgain()
      if (shouldForget) {
        watchNeedsDescForget.current = false
        forgetDescriptions()
      }
      setState((s) => applySnapshotPatch(s, {
        data,
        ...(data.partSummaries ? { parts: data.partSummaries, partsError: "" } : {}),
        drafts,
        ...inspectorPatch,
      }))
    } catch {
      // Quiet background refreshes never clobber foreground notices/errors; manual Refresh still surfaces errors.
    } finally {
      watchInFlight.current = false
      if (watchPending.current && !busy.current) {
        watchPending.current = false
        scheduleWatchRefreshRef.current()
      }
    }
  }, [forgetDescriptions, readOpenInspectorPatch, requestSnapshot, readAgain])
  const scheduleWatchRefresh = React.useCallback(() => {
    if (watchTimer.current !== null) clearTimeout(watchTimer.current)
    watchTimer.current = setTimeout(() => {
      watchTimer.current = null
      void runWatchRefresh()
    }, 150)
  }, [runWatchRefresh])
  scheduleWatchRefreshRef.current = scheduleWatchRefresh

  React.useEffect(() => {
    const bridge = window.packdeckWatch
    if (!bridge) return
    const unsubscribe = bridge.onChange((event) => {
      if (event.warning && warnedWatch.current !== event.warning) {
        warnedWatch.current = event.warning
        setState((s) => ({ ...s, notice: joinNotices(s.notice, event.warning) }))
      }
      if (!event.paths.length) return
      if (event.paths.some((file) => !/[/\\]\.packdeck[/\\][^/\\]+\.(?:json|toml)$/i.test(file))) {
        watchNeedsDescForget.current = true
      }
      if (busy.current) {
        watchPending.current = true
        return
      }
      scheduleWatchRefresh()
    })
    const onShown = () => {
      // A refresh already on its way covers what waited too.
      if (!document.hidden && watchPending.current && !busy.current && watchTimer.current === null) void runWatchRefresh()
    }
    document.addEventListener("visibilitychange", onShown)
    const cleanup = () => {
      unsubscribe()
      document.removeEventListener("visibilitychange", onShown)
      if (watchTimer.current !== null) {
        clearTimeout(watchTimer.current)
        watchTimer.current = null
      }
    }
    window.addEventListener("beforeunload", cleanup, { once: true })
    return () => {
      window.removeEventListener("beforeunload", cleanup)
      cleanup()
    }
  }, [keep, runWatchRefresh, scheduleWatchRefresh])

  React.useEffect(() => { if (!state.busy) void readDescription() }, [state.busy, readDescription])

  // The engine answers one request at a time and this one can take longer than a snapshot, so it is asked for once a
  // checked library is on screen and has settled: neither the opening nor a switch pressed at once waits for it. An
  // answer older than the library on screen is dropped, and the rows it would replace stay until the next one.
  React.useEffect(() => {
    if (state.busy || !state.data) return
    const namedAtRead = namedFolders(state.data.unopenedFolders)
    let current = true
    const timer = setTimeout(() => {
      request("packdeck.doctor", { folders: false }).then(
        (report: HealthReport) => { if (current) keep({ health: { report, error: "", namedAtRead } }) },
        (error: unknown) => { if (current) keep({ health: { report: null, error: (error as Error)?.message || String(error) } }) },
      )
    }, HEALTH_SETTLE_MS)
    return () => { current = false; clearTimeout(timer) }
  }, [state.busy, state.data, keep])

  // A coding agent stages sets from outside the app, so they are read again whenever a request ends, whenever the window
  // comes back into focus and on going to Home or Plugins, where they are shown. A failed read drops what was last read,
  // so nothing offers a set that may be gone, and Home and the change card say why.
  const [stagedAsk, setStagedAsk] = React.useState(0)
  const askStaged = React.useCallback(() => setStagedAsk((n) => n + 1), [])
  React.useEffect(() => {
    window.addEventListener("focus", askStaged)
    return () => window.removeEventListener("focus", askStaged)
  }, [askStaged])
  React.useEffect(() => {
    if (state.busy) return
    let live = true
    request("packdeck.plugins.staged").then(
      (staged: StagedSet[]) => { if (live) keep({ staged, stagedError: "" }) },
      (error: unknown) => { if (live) keep({ staged: null, stagedError: (error as Error)?.message || String(error) }) },
    )
    return () => { live = false }
  }, [state.busy, state.data, stagedAsk, keep])

  // The routes check runs Claude Code, so Create reuses the last answer; Settings, a sign-in and Disconnect ask
  // again. A second ask while one is in flight waits on that one, and a failed check is forgotten so the next ask
  // tries again.
  const historyRead = React.useRef(0)
  const refreshSendHistory = React.useCallback(async () => {
    const read = ++historyRead.current
    const routeHistory = await request("packdeck.routes.recent").catch(() => [])
    if (read === historyRead.current) set({ routeHistory: Array.isArray(routeHistory) ? routeHistory : [] })
  }, [set])
  const routesCheck = React.useRef<Promise<void> | null>(null)
  const loadRoutes = React.useCallback((again = false) => {
    if (routesCheck.current && !again) return routesCheck.current
    void refreshSendHistory()
    const check: Promise<void> = request("packdeck.routes").then(
      (routes) => { if (routesCheck.current === check) set({ routes, routesError: "" }) },
      (error) => {
        if (routesCheck.current !== check) return
        routesCheck.current = null
        set({ routes: null, routesError: (error as Error)?.message || String(error) })
      },
    )
    routesCheck.current = check
    // Settings asks again from its opening effect, where set and its flushSync may not run, so the clear uses keep.
    if (again) keep({ routes: null, routesError: "" })
    return check
  }, [set, keep, refreshSendHistory])
  // A route switched on or off changes what the cached check says, so it is asked again.
  const routesOff = (state.data?.pluginsOff ?? []).filter((id) => id.startsWith("route:")).join(" ")
  const routesFor = React.useRef(routesOff)
  React.useEffect(() => {
    if (routesFor.current === routesOff) return
    routesFor.current = routesOff
    if (routesCheck.current) void loadRoutes(true)
  }, [routesOff, loadRoutes])
  // A direct Send can only report cancellation when Cancel was pressed and the engine confirms it.
  const cancelled = React.useRef(new Set<string>())
  const mounted = React.useRef(true)
  const sendPolls = React.useRef(new Map<string, ReturnType<typeof setInterval>>())
  React.useEffect(() => () => {
    mounted.current = false
    for (const poll of sendPolls.current.values()) clearInterval(poll)
    sendPolls.current.clear()
  }, [])
  // Sign-ins that Cancel was pressed on, by session, so their end reads as cancelled.
  const signInCancelled = React.useRef(new Set<string>())
  const sendCount = React.useRef(0)
  const updateAsk = React.useCallback((patch: Partial<AskState>) => set((s) => ({ ask: { ...s.ask, ...patch } })), [set])
  // Ask and Ask Packdeck share the private conversations; each lists only its own.
  const refreshAsk = React.useCallback(async () => {
    try { updateAsk({ list: (await request("packdeck.ask.list") as AskSummary[]).filter((item) => item.kind !== "plan"), refused: "" }) }
    catch (error) { updateAsk({ list: [], current: null, shown: null, refused: (error as Error)?.message || String(error) }) }
  }, [updateAsk])
  const updatePlan = React.useCallback((patch: Partial<PlanState>) => set((s) => ({ plan: { ...s.plan, ...patch } })), [set])
  const refreshPlan = React.useCallback(async () => {
    try { updatePlan({ list: (await request("packdeck.ask.list") as AskSummary[]).filter((item) => item.kind === "plan"), refused: "" }) }
    catch (error) { updatePlan({ list: [], current: null, shown: null, refused: (error as Error)?.message || String(error) }) }
  }, [updatePlan])

  const sendViewPatch = ({ target, scope, send }: Pick<ActiveSend, "target" | "scope" | "send">, data: Snapshot | null, drafts: DraftSummary[], current: State): Partial<State> => {
    const clear = { reader: null, confirmPack: "", sharedSwitch: null, focusConnections: false, focusAgents: false, revealSend: send }
    if (scope === "draft") {
      if (viewOn(data, "studio")) {
        const known = drafts.some((d) => d.id === target) || Boolean(current.sending[target])
        return {
          ...clear,
          view: "studio",
          thread: known ? target : "",
          ...(current.addOpen && current.addThread !== target ? { addOpen: false, addThread: "" } : {}),
        }
      }
      if (data?.liveReply === "tab" && viewOn(data, "live")) return { ...clear, view: "live" }
      return { ...clear, view: "studio", thread: target }
    }
    if (scope === "ask") return { ...clear, view: "studio", thread: "", compose: "ask", addOpen: false, addThread: "" }
    if (scope === "plan") {
      if (data?.askPanel === "studio") return { ...clear, view: "studio", thread: "", compose: "plan", addOpen: false, addThread: "" }
      if (viewOn(data, "ask-packdeck")) return { askDock: true, revealSend: send }
      return {}
    }
    return { ...clear, view: "studio", thread: "", compose: "organize", addOpen: false, addThread: "" }
  }

  const initialSendViewPatch = (active: ActiveSend[], data: Snapshot | null, drafts: DraftSummary[], current: State): Partial<State> => {
    const asking = active.find((item) => item.permission !== null)
    if (asking) return sendViewPatch(asking, data, drafts, current)
    const draft = active.find((item) => item.scope === "draft")
    if (draft && data?.liveReply === "tab" && viewOn(data, "live")) return { view: "live", reader: null, confirmPack: "", revealSend: draft.send }
    const first = active[0]
    return first ? sendViewPatch(first, data, drafts, current) : {}
  }

  const stopSendPoll = (send: string) => {
    clearInterval(sendPolls.current.get(send))
    sendPolls.current.delete(send)
  }
  const failedSend = (send: string, error: unknown): SendOutcome => {
    const message = (error as Error)?.message || String(error)
    return cancelled.current.has(send) && /^Send cancelled\b/.test(message)
      ? { status: "cancelled" }
      : { status: "failed", message }
  }
  const finishSend = async (active: SendTarget, outcome: SendOutcome, options: { notes?: string[]; shown?: AskRequest | PlanRequest; reopened?: boolean } = {}) => {
    const { target, send, scope } = active
    stopSendPoll(send)
    cancelled.current.delete(send)
    if (!mounted.current) return
    const checked = outcome.status === "checked"
    const label = (checked && outcome.label) || active.label
    const done: Partial<State> = {}
    if (outcome.status === "cancelled") {
      done.notice = scope === "ask" || scope === "plan"
        ? `Send to ${label} cancelled. Nothing was kept.`
        : `Send to ${label} cancelled. Nothing was applied.`
    } else if (!checked) {
      done.error = outcome.message
    }
    const finish = (patch: (s: State) => Partial<State>) => {
      if (options.notes?.length) done.notice = joinNotices(done.notice, ...options.notes)
      if (mounted.current) set((s) => {
        if (s.sending[target]?.send !== send) return {}
        const { [target]: _, ...sending } = s.sending
        return { ...done, sending, ...patch(s) }
      })
    }
    if (scope === "draft") {
      if (checked) done.notice = `Sent to ${label}. The reply was checked as a pasted one would be.`
      try { done.drafts = await request("packdeck.draft.list") } catch { /* the next request reads it again */ }
      finish((s) => ({ sent: { ...s.sent, [target]: { request: active.request, label, checked, text: done.error || done.notice || "" } } }))
      return
    }
    const clearPreview = outcome.status === "stale-preview"
    if (scope === "ask") {
      const conversation = checked ? outcome.value as AskConversation : undefined
      if (conversation) done.notice = `Sent to ${label}. The answer was kept in this conversation.`
      finish((s) => conversation ? { ask: { ...s.ask, current: conversation, shown: null, text: "", attachment: "", pasted: "" } }
        : clearPreview && s.ask.shown === options.shown ? { ask: { ...s.ask, shown: null, pasted: "" } } : {})
      if (conversation) { await refreshAsk(); await refreshSendHistory() }
      return
    }
    if (scope === "plan") {
      const conversation = checked ? outcome.value as PlanConversation : undefined
      if (conversation) done.notice = `Sent to ${label}. The answer was kept in this conversation; nothing changes until you press Apply.`
      finish((s) => conversation ? { plan: { ...s.plan, current: conversation, shown: null, text: "", pasted: "" } }
        : clearPreview && s.plan.shown === options.shown ? { plan: { ...s.plan, shown: null, pasted: "" } } : {})
      if (conversation) { await refreshPlan(); await refreshSendHistory() }
      return
    }
    const result = checked ? outcome.value as OrganizerSendResult : null
    const completed = active.organizer && { ...active.organizer, sha256: active.request, send }
    const stale = outcome.status === "failed" && Boolean(outcome.stale)
    let restored: OrganizerRequest | undefined
    let reply = result?.reply ?? null
    if (result) {
      done.notice = [`Sent to ${label}. The reply was checked; nothing changes until you apply tags.`, result.warning].filter(Boolean).join(" ")
      if (options.reopened && completed) {
        try {
          const shown: OrganizerRequest = await request("packdeck.organize.request", { page: completed.page })
          if (organizerBatch(shown) !== organizerBatch(completed)) throw new Error("The library changed after the Organizer Send. Show the new request before applying tags.")
          if (!shown.reply && !result.warning) throw new Error(shown.replyWarning || "Packdeck could not read the checked Organizer reply.")
          restored = shown
          reply = shown.reply ?? result.reply
        } catch (error) {
          done.notice = ""
          done.error = (error as Error)?.message || String(error)
          reply = null
        }
      }
    }
    finish((s) => {
      const selected = s.organizer ?? (restored && { shown: restored, reply: null, picked: [] })
      if (!completed || !selected) return {}
      // Do not replace another batch's reply or messages when an older Send ends.
      if (organizerBatch(selected.shown) !== organizerBatch(completed)) return { error: s.error, notice: s.notice }
      return finishOrganizerSend({ ...s, organizer: selected }, completed, done, reply, stale)
    })
    if (result) await refreshSendHistory()
  }

  // The original window gets the outcome on the Send call. A reopened window has only its status stream.
  const pollSend = (target: string, sending: Sending, onFinished?: (outcome: SendOutcome) => void) => {
    const { send } = sending
    let reading = false
    let end = sending.end
    const poll = setInterval(() => {
      if (reading || !mounted.current) return
      reading = true
      request("packdeck.send.status", { send, since: end }).then((answer) => {
        if (!mounted.current || sendPolls.current.get(send) !== poll) return
        if (onFinished && answer.running === false) {
          onFinished(answer.outcome ?? { status: "failed", message: "Packdeck lost track of this Send. Its outcome is unknown." })
          return
        }
        end = answer.end
        set((s) => {
          const now = s.sending[target]
          if (now?.send !== send) return {}
          return { sending: { ...s.sending, [target]: {
            ...now,
            cancelling: now.cancelling || Boolean(answer.cancelling),
            stage: answer.stage,
            reply: now.reply + answer.reply,
            thinking: now.thinking + answer.thinking,
            end,
            permission: answer.permission,
          } } }
        })
      }, () => undefined).finally(() => { reading = false })
    }, 400)
    sendPolls.current.set(send, poll)
  }

  const attachRunningSendsRef = React.useRef<(list: ActiveSend[]) => Record<string, Sending>>(() => ({}))
  attachRunningSendsRef.current = (list: ActiveSend[]): Record<string, Sending> => {
    const added: Record<string, Sending> = {}
    for (const active of list) {
      if (sendPolls.current.has(active.send)) continue
      const { send, target, request: hash, kind, label, model, startedAt, cancelling, stage, reply, thinking, end, permission } = active
      const sending = added[target] = { send, request: hash, kind, label, model, startedAt, cancelling, stage, reply, thinking, end, permission }
      if ((active.scope === "ask" || active.scope === "plan") && active.conversation) {
        const scope = active.scope
        void request("packdeck.ask.get", { id: active.conversation }).then((conversation) => {
          if (!mounted.current || !conversation) return
          set((s) => s.sending[target]?.send !== send ? {} : scope === "ask"
            ? { ask: { ...s.ask, current: conversation } }
            : { plan: { ...s.plan, current: conversation } })
        }, () => undefined)
      }
      pollSend(target, sending, (outcome) => { void finishSend(active, outcome, { reopened: true }) })
    }
    return added
  }

  const beginSend = (target: string, route: SendRoute, scope: SendScope, request = "", kind = "", organizer?: SendTarget["organizer"]): SendTarget => {
    const startedAt = Date.now()
    const send = `send-${startedAt}-${++sendCount.current}`
    const { label, model } = route
    const sending: Sending = { send, request, kind, label, model, startedAt, cancelling: false, stage: null, reply: "", thinking: "", end: { reply: 0, thinking: 0 }, permission: null }
    set((s) => ({ error: "", notice: "", sent: Object.fromEntries(Object.entries(s.sent).filter(([key]) => key !== target)), sending: { ...s.sending, [target]: sending } }))
    pollSend(target, sending)
    return { send, target, scope, request, label, organizer }
  }

  const recentRoutes = [...new Set([...(state.routeHistory ?? []), ...state.drafts.flatMap((d) => d.routeUses ?? (d.sentAt === null ? [] : [{ at: d.sentAt, route: d.route }])),
    ...(state.ask.current?.messages ?? []).flatMap((m) => m.route ? [{ at: m.at, route: m.route }] : []),
    ...(state.plan.current?.messages ?? []).flatMap((m) => m.route ? [{ at: m.at, route: m.route }] : [])]
    .sort((a, b) => b.at - a.at).map(({ route }) => route))]
  const profiles = state.data?.profiles ?? []
  const profilesError = state.data?.profilesError ?? ""
  const bindings = React.useMemo(() => state.data?.bindings ?? [], [state.data?.bindings])
  const bindingsError = state.data?.bindingsError ?? ""
  const agents = React.useMemo<AgentIdentity[]>(() => (state.data?.agents ?? HARNESSES.filter((agent) => agent.id !== "custom")).map((agent) => ({ ...agent, paused: state.data?.pluginsOff?.includes(`agent:${agent.id}`) })), [state.data?.agents, state.data?.pluginsOff])
  // Rows take the labels as a property, so they keep one identity until an agent's name changes.
  const named = JSON.stringify(agents.map((agent) => [agent.id, agent.short]))
  const labels = React.useMemo<Record<string, string>>(() => Object.fromEntries([...HARNESSES.map((agent) => [agent.id, agent.short]), ...JSON.parse(named)]), [named])
  const packs = React.useMemo(() => (state.data?.packs ?? []).map((pack) => {
    const id = harnessIconKeyFromPackId(pack.id, agents)
    const agent = id && agents.find((agent) => agent.id === id)
    return id ? { ...pack, sourceHarness: id, agent: agent || undefined } : pack
  }), [state.data?.packs, agents])
  const installed = React.useMemo(() => state.data?.installed ?? [], [state.data?.installed])
  const packMap = React.useMemo(() => new Map(packs.map((pack) => [pack.id, pack])), [packs])
  const packFor = (id: string) => packMap.get(id)
  const profileFor = (name: string) => profiles.find((p) => p.name === name)
  // The profile Library and the Reader add to: the chosen one, else the selected one, else the first.
  const target = profileFor(state.target) ?? profileFor(state.selected) ?? profiles[0]
  const memberSkills = (p: Profile) => p.members.flatMap((m) => (!m.kind || m.kind === "skill") ? (packFor(m.packId)?.skills ?? []).filter((s) => !m.skillName || m.skillName === s.name) : [])
  const enabled = React.useMemo(() => indexSkillSwitches(state.data, packMap),
    // The parts it reads: a snapshot that leaves them alone keeps the index, and with it every list built from it.
    [state.data?.pluginsOff, state.data?.agents, state.data?.packs, state.data?.installed, state.data?.switches, state.data?.grokSkillsOff, state.data?.keptByPlugin, packMap])
  const tags = React.useMemo(() => state.data?.tags ?? {}, [state.data?.tags])
  const crew = state.data?.crew
  const hooks = React.useMemo(() => state.data?.hooks ?? [], [state.data?.hooks])
  const subagents = React.useMemo(() => state.data?.subagents ?? [], [state.data?.subagents])
  const mcpServers = React.useMemo(() => state.data?.mcpServers ?? [], [state.data?.mcpServers])
  const commands = React.useMemo(() => state.data?.commands ?? [], [state.data?.commands])
  const parts = state.parts
  const partsError = state.partsError
  // The Library's notices name each file and folder it could not read, and the notice above every screen names each damaged
  // saved file, so the duplicate check's warning is not a second one. A closed folder's name covers what is in it.
  const unopened = state.data?.unopenedFolders
  const switchesError = state.data?.switchesError
  const stateError = state.data?.stateError
  const dedupe = React.useMemo(() => {
    const found = state.data?.dedupe
    const unread = [...installed.filter((skill) => skill.unreadable).map(skillFile), ...(unopened ?? []).map((folder) => folder.path)]
    const said = new Set([switchesError, profilesError, stateError].filter(Boolean))
    return found && (unread.length || said.size)
      ? { ...found, warnings: found.warnings.filter(({ path, message }) => !(path && unread.some((name) => covers(name, path))) && !said.has(message)) }
      : found
  }, [state.data?.dedupe, installed, unopened, switchesError, profilesError, stateError])
  const getCatalog = React.useMemo(() => {
    let catalog: CatalogSkill[] | undefined
    return () => catalog ??= buildCatalogSkills(packs, installed, enabled, tags, labels, crew, profilesError ? null : profiles, state.data?.savedCopies)
  }, [packs, installed, enabled, tags, labels, crew, profiles, profilesError, state.data?.savedCopies])
  const getSkillDuplicates = React.useMemo(() => {
    let map: Map<string, SkillDuplicateStatus> | undefined
    return () => {
      if (map) return map
      const hasSkillOverlaps = Boolean(
        dedupe && (
          dedupe.activeDuplicates.some((o) => o.kind === "skill") ||
          dedupe.shadowed.some((o) => o.kind === "skill") ||
          dedupe.symlinkAliases.some((o) => o.kind === "skill")
        ),
      )
      return (map = hasSkillOverlaps ? buildSkillDuplicateMap(dedupe, getCatalog(), profiles) : new Map<string, SkillDuplicateStatus>())
    }
  }, [dedupe, getCatalog, profiles])
  const clashes = state.data?.clashes ?? []
  const allClashes = state.data?.allClashes ?? []

  const needsProfilePreview = (name: string, profile: Profile | undefined, exclusive = false, previewClashes = clashes) =>
    needsPreview({ confirmed: hasConfirmedProfileScope(name, profile), profile, clashes: previewClashes, parts, partsUnknown: Boolean(partsError), singleSkillSwitch: state.data?.singleSkillSwitch, exclusive })
  const firstDoneShown = Boolean(state.firstDone && profileFor(state.firstDone.name)?.on)
  // The first minute's last screen lists the reload steps itself, so they are not counted a second time.
  const needs = React.useMemo(() => homeNeeds({
    // An unread library draws no Needs you list, so the sidebar counts no set for it.
    ...(state.data ? { staged: state.staged ?? [], stagedError: state.stagedError } : {}),
    clashes: state.data?.clashes ?? [], parts, dedupe, reload: state.reload, health: state.health, mcpServers, noProfile: !profiles.length,
    named: namedFolders(unopened),
    packTitle: (id) => { const pack = packMap.get(id); return pack && packTitle(pack) }, reloadShown: firstDoneShown,
    versions: (clash) => clashVersions(clash, profiles, { memberSkills, hooks, subagents, mcpServers, commands, parts }),
    desktop: (clash) => desktopServer(clash, agents, profiles, (profile) => contentsOf(profile, { memberSkills, hooks, subagents, mcpServers, commands, parts })),
  }), [state.data, parts, dedupe, state.reload, state.staged, state.stagedError, state.health, firstDoneShown, packMap])
  const undoOf = (text: string, switches: ProfileSwitch[]): Undo | undefined => {
    const back = undoSwitches(switches, profiles)
    return back.length ? { text, back: { profiles: back } } : undefined
  }

  const askBeforeOff = (item: InstalledSkill, harness?: HarnessId | "all") => {
    const kept = keptByLink(item, harness)
    if (kept) set({ confirmOff: { pack: item.packId, path: item.relativePath, name: item.name, harness, reason: kept.detail!, warning: kept.offAnyway! } })
    return Boolean(kept)
  }
  const runSharedSwitch = (
    kind: SharedSwitch["kind"],
    send: () => Promise<unknown>,
    activity: string,
    opts: {
      enabled: boolean
      requestedHarness?: HarnessId
      batchTargets?: Array<{ id: string; enabled: boolean; harness?: HarnessId }>
      confirming?: boolean
      undo?: (value: unknown) => Undo | undefined
    },
  ) =>
    void run(send, activity, undefined, undefined, opts.undo, ({ value, error }) => {
      if (error) return opts.confirming ? { sharedSwitch: null } : undefined
      const { needsConfirmation: raw, leftOut } = (value ?? {}) as { needsConfirmation?: HookSharedReaders | HookSharedReaders[]; leftOut?: HookLeftOut[] }
      const items = Array.isArray(raw) ? raw : raw ? [raw] : []
      if (items.length && (opts.requestedHarness || items[0]?.requestedHarness)) {
        return {
          sharedSwitch: {
            kind,
            enabled: opts.enabled,
            requestedHarness: opts.requestedHarness ?? items[0]!.requestedHarness,
            items,
            leftOut,
            ...(opts.batchTargets ? { batch: { targets: opts.batchTargets } } : {}),
            ...(opts.confirming ? { readersChanged: true } : {}),
          },
        }
      }
      return opts.confirming ? { sharedSwitch: null } : undefined
    })
  // Both answer from what the engine changed, so a refused, asked or unchanged switch offers no Undo.
  const undoOne = (planned: EntityUndoItem | null, what: string) => planned ? (value: unknown): Undo | undefined => {
    const back = resolveEntityUndo(planned, value)
    return back.length ? { text: `Switched ${planned.enabled ? "off" : "on"} ${what}`, back: { entities: back } } : undefined
  } : undefined
  const undoMany = (kind: EntityUndoItem["kind"], noun: string, items: Array<{ id: string; enabled: boolean; harness?: HarnessId }>, enabled: boolean) => (value: unknown): Undo | undefined => {
    const back = batchEntityUndo(kind, items, value)
    return back.length ? { text: `Switched ${enabled ? "on" : "off"} ${count(back.length, noun)}`, back: { entities: back } } : undefined
  }
  const switchSubagents = (items: AgentSwitch[], batch: boolean, confirming = false) => {
    const [{ id, enabled, harness }] = items
    const agent = subagents.find((item) => item.id === id)
    const what = agent?.name ?? id
    const forAgent = harness && !confirming ? ` for ${labels[harness] ?? harness}` : ""
    runSharedSwitch(
      "subagent",
      async () => {
        const result = await (batch ? request("packdeck.agents.toggleMany", { items }) : request("packdeck.agents.toggle", items[0]))
        const shared = result?.shared as SharedAgentSwitch[] | undefined
        return { ...result, needsConfirmation: shared?.map(({ target, ...item }) => ({ ...item, sourceFile: target, requestedHarness: harness })) }
      },
      batch
        ? `${enabled ? "Enabling" : "Disabling"} ${count(items.length, "agent")}`
        : `Switching agent ${what} ${enabled ? "on" : "off"}${forAgent}`,
      {
        enabled,
        requestedHarness: harness,
        ...(batch ? { batchTargets: items } : {}),
        confirming,
        undo: batch
          ? undoMany("agent", "subagent", items, enabled)
          : undoOne(agentUndoItem(agent, enabled, harness), switchesOneAgent("agent", agent?.states, harness) ? `${what}${forAgent}` : what),
      },
    )
  }

  // Where the keyboard goes back to when the panel closes. An item opened from inside the panel keeps the first place.
  const rememberTrigger = () => {
    const from = document.activeElement
    if (from?.closest("[data-item-panel]")) return
    readerTrigger.current = from && from !== document.body ? { node: from, key: from.getAttribute("data-focus-key") } : null
  }
  const actions = {
    go: (view: View, mode?: SkillsMode, hubTab?: HubTab) => {
      const nextHubTab = hubTab ?? (view === "skills" && mode ? "skills" : undefined)
      set((s) => ({
        view,
        ...(mode ? { skillsMode: mode } : {}),
        ...(nextHubTab ? openType(s, nextHubTab) : {}),
        reader: null,
        confirmPack: "",
        sharedSwitch: null,
        focusConnections: false,
        focusAgents: false,
        focusCreateAi: false,
        ...(view === "settings" ? { settingsPage: null } : {}),
        ...(view === "studio" && s.view !== "studio" && !s.thread && !s.createSession.text.trim()
          ? { createSession: { ...s.createSession, exampleIndex: nextCreateExample(s.createSession.exampleIndex) } }
          : {}),
        focusStaged: false,
        ...(view === "profiles" ? { profileOpen: "", packReview: "" } : {}),
      }))
      if (view === "plugins" || view === "profiles") askStaged()
    },
    openSettingsPage: (page: SettingsPage, opts: { focusCreateAi?: boolean; focusAgents?: boolean; focusConnections?: boolean } = {}) => {
      set({
        view: "settings",
        settingsPage: page,
        reader: null,
        confirmPack: "",
        sharedSwitch: null,
        focusCreateAi: Boolean(opts.focusCreateAi),
        focusAgents: Boolean(opts.focusAgents),
        focusConnections: Boolean(opts.focusConnections),
      })
    },
    setCreateAi: (route: string) => {
      try {
        if (route) localStorage.setItem(CREATE_AI_KEY, route)
        else localStorage.removeItem(CREATE_AI_KEY)
      } catch { /* lasts until the window closes */ }
      set({ createAi: route })
    },
    setCreateAgentsExcluded: (excluded: string[]) => {
      try { localStorage.setItem(CREATE_AGENTS_EXCLUDED_KEY, JSON.stringify(excluded)) } catch { /* lasts until the window closes */ }
      set({ createAgentsExcluded: excluded })
    },
    updateCreateSession: (patch: Partial<CreateSession>) => set((s) => ({ createSession: { ...s.createSession, ...patch } })),
    setDraftFollowUp: (id: string, text: string) => set((s) => {
      if (!text) {
        if (!(id in s.draftFollowUps)) return {}
        const next = { ...s.draftFollowUps }
        delete next[id]
        return { draftFollowUps: next }
      }
      return { draftFollowUps: { ...s.draftFollowUps, [id]: text } }
    }),
    resetCreateSession: () => set((s) => ({
      thread: "",
      compose: "build-skill",
      openThreadRequest: false,
      createSession: emptyCreateSession(nextCreateExample(s.createSession.exampleIndex)),
    })),
    openCreateWithAsk: (words: string) => {
      const trimmed = words.trim()
      set((s) => ({
        view: "studio",
        thread: "",
        compose: "ask",
        openThreadRequest: false,
        reader: null,
        confirmPack: "",
        sharedSwitch: null,
        paletteOpen: false,
        ask: { ...s.ask, current: null, text: trimmed, shown: null, pasted: "" },
        createSession: {
          ...s.createSession,
          text: trimmed,
          jobOverride: "ask",
          jobOverrideText: trimmed,
          askClarify: false,
          mixSetupOpen: false,
          mixReady: false,
          requestOpen: true,
          manualPasteOpen: false,
          manualCopyFailed: false,
          copiedSha256: null,
          pastedReply: "",
          stagedDraftId: null,
          stagedDraftKey: "",
        },
      }))
    },
    // The review is the change card in the Plugins view; Home only takes the person there.
    reviewStaged: () => {
      actions.go("plugins")
      set({ focusStaged: true })
    },
    // The panel holds one item of the type on screen, so it closes with it.
    setHubTab: (hubTab: HubTab) => set((s) => ({ ...openType(s, hubTab), confirmPack: "", sharedSwitch: null, ...(hubTab === s.hubTab ? {} : { reader: null }) })),
    // Opens the Library at one pack's heading. Whatever narrows the list could hide that pack, so it is cleared.
    showPack: (pack: string, also: Partial<State> = {}) => {
      librarySearch.set("")
      set((s) => ({
        view: "skills", hubTab: "skills", ...NOT_PICKING, skillsMode: "packs", skillsLayout: s.skillsLayout === "matrix" ? "list" : s.skillsLayout,
        filters: NO_FILTERS, filtersOpen: false, onlyOn: false, packAim: pack, confirmPack: "", sharedSwitch: null, reader: null, ...also,
      }))
    },
    // Opens the Library to pick skills for one profile, from all there are.
    pickFor: (profile: string) => {
      librarySearch.set("")
      set((s) => ({
        view: "skills", ...openType(s, "skills"), skillsMode: "packs", skillsLayout: s.skillsLayout === "matrix" ? "list" : s.skillsLayout,
        filters: NO_FILTERS, filtersOpen: false, onlyOn: false, target: profile, addTo: profile, picking: true, confirmPack: "", sharedSwitch: null, reader: null,
      }))
    },
    setShowDetails: (showDetails: boolean) => {
      try { localStorage.setItem(SHOW_DETAILS_KEY, showDetails ? "on" : "off") } catch { /* It lasts until the window closes. */ }
      set({ showDetails })
    },
    toggleProfile: (name: string, nextEnabled: boolean, preview = false, notes?: string[]) => {
      const profile = profileFor(name)
      const projected = switchClashes(profiles, [{ name, enabled: nextEnabled }], allClashes, clashes, false)
      if (preview || needsProfilePreview(name, profile, false, projected)) set({ profileImpact: { name, enabled: nextEnabled, notes } })
      else void run(() => request("packdeck.profile.switch", { name, enabled: nextEnabled }).catch(actions.refreshAfterSwitchRefusal),
        profileSwitchLabel(name, nextEnabled, state.data), undoOf(`${name} is ${nextEnabled ? "on" : "off"}`, [{ name, enabled: nextEnabled }]))
    },
    useProfile: (name: string, exclusive = true, preview = false, notes?: string[]) => {
      const profile = profileFor(name)
      const switches = impactSwitches({ name, enabled: true, exclusive }, profiles)
      const projected = switchClashes(profiles, switches, allClashes, clashes, exclusive)
      const affectedNeedsPreview = preview || needsProfilePreview(name, profile, exclusive, projected) ||
        (exclusive && profiles.some((other) => other.name !== name && other.on && needsProfilePreview(other.name, other, true, projected)))
      if (affectedNeedsPreview) set({ profileImpact: { name, enabled: true, exclusive, notes } })
      else void run(() => request("packdeck.profile.use", { name, exclusive }).catch(actions.refreshAfterSwitchRefusal),
        exclusive ? `Switching to ${name} only` : profileSwitchLabel(name, true, state.data),
        undoOf(exclusive ? `Only ${name} is on` : `${name} is on`, switches))
    },
    undoLast: () => {
      const back = state.undo?.back
      if (!back) return
      if ("skill" in back) {
        const { pack, name, relativePath, installed: inFolder } = back.skill
        if (inFolder) actions.toggleInstalled(pack, relativePath ?? name, back.enabled)
        else if (enabled(pack, name, undefined, relativePath) !== back.enabled) actions.toggleSkill(pack, name, relativePath)
        else set({ undo: null })
        return
      }
      if ("entities" in back) {
        set({ undo: null })
        const items = back.entities
        if (items.length === 0) return
        const first = items[0]
        if (first.kind === "hook") actions.toggleHooksBatch(items, first.enabled)
        else if (first.kind === "agent") actions.toggleAgentsBatch(items)
        else if (first.kind === "mcp") actions.toggleMcpBatch(items, first.enabled)
        else actions.toggleCommandsBatch(items, first.enabled)
        return
      }
      if ("skillsBatch" in back) {
        set({ undo: null })
        actions.toggleSkillsBatch(back.skillsBatch.installed, [], back.skillsBatch.library, back.skillsBatch.enabled)
        return
      }
      const [only, ...more] = back.profiles
      if (!more.length) { set({ undo: null }); actions.toggleProfile(only.name, only.enabled); return }
      // Several profiles move together, so they go as one checked set, previewed when any one of them would be.
      const impact = { ...only, back: back.profiles }
      const switches = impactSwitches(impact, profiles)
      const projected = switchClashes(profiles, switches, allClashes, clashes, false)
      if (back.profiles.some((item) => needsProfilePreview(item.name, profileFor(item.name), false, projected))) { set({ undo: null, profileImpact: impact }); return }
      const change: ChangeSet = { operations: switches.map((item) => ({ op: "switch", id: `profile:${item.name}`, enabled: item.enabled })) }
      void run(() => applyChecked(change).catch(actions.refreshAfterSwitchRefusal), "Undoing the switch", undoOf("Undone", back.profiles))
    },
    openPackReview: (packId: string) => set({ view: "profiles", packReview: packId, profileOpen: "", reader: null, create: false, confirmPack: "", sharedSwitch: null }),
    openProfile: (name: string) => set({ view: "profiles", packReview: "", profileOpen: name, selected: name, target: name, reader: null, create: false, confirmPack: "", sharedSwitch: null }),
    addMember: (name: string, pack: string, skill: string, relativePath?: string) => {
      void run(
        () => request("packdeck.profile.add", { name, pack, skill, ...(relativePath ? { relativePath } : {}) }),
        `Adding ${skill} to ${name}`,
      )
    },
    addManyMembers: (name: string, items: Array<{ packId: string; skillName?: string; relativePath?: string; kind?: ProfileMemberKind; memberId?: string; memberName?: string }>) => {
      const noun = items[0]?.kind === "hook" ? "hook" : items[0]?.kind === "agent" ? "agent" : items[0]?.kind === "mcp" ? "tool server" : items[0]?.kind === "command" ? "command" : "skill"
      void run(() => request("packdeck.profile.addMany", { name, items }), `Adding ${count(items.length, noun)} to ${name}`)
    },
    addEntityToProfile: (name: string, pack: string, kind: "hook" | "agent" | "mcp" | "command", memberId: string, memberName: string) =>
      void run(
        () => request("packdeck.profile.add", { name, pack, kind, memberId, memberName }),
        `Adding ${memberName} to ${name}`,
      ),
    toggleHook: (id: string, nextEnabled: boolean, harness?: HarnessId, opts?: { singleAgent?: boolean }) => {
      const hook = hooks.find((item) => item.id === id)
      const what = hook ? hookTitle(hook) : id
      const forAgent = harness ? ` for ${labels[harness] ?? harness}` : ""
      const singleAgent = Boolean(opts?.singleAgent && harness)
      runSharedSwitch(
        "hook",
        () => request("packdeck.hooks.toggle", { id, enabled: nextEnabled, ...(harness ? { harness } : {}), ...(singleAgent ? { singleAgent: true } : {}) }),
        `Switching hook ${what} ${nextEnabled ? "on" : "off"}${forAgent}`,
        {
          enabled: nextEnabled,
          requestedHarness: harness,
          undo: undoOne(hookUndoItem(hook, nextEnabled, harness), switchesOneAgent("hook", hook?.states, harness) ? `${what}${forAgent}` : what),
        },
      )
    },
    toggleHooksBatch: (items: Array<{ expect?: string; id: string; enabled: boolean; harness?: HarnessId }>, nextEnabled: boolean, singleAgentHarness?: HarnessId) =>
      runSharedSwitch(
        "hook",
        () => request("packdeck.hooks.toggleMany", { items, ...(singleAgentHarness ? { singleAgent: true } : {}) }),
        `${nextEnabled ? "Enabling" : "Disabling"} ${count(items.length, "hook")}`,
        {
          enabled: nextEnabled,
          requestedHarness: singleAgentHarness,
          ...(singleAgentHarness ? { batchTargets: items } : {}),
          undo: undoMany("hook", "hook", items, nextEnabled),
        },
      ),
    cancelSharedSwitch: () => set({ sharedSwitch: null }),
    confirmSharedSwitch: () => {
      const confirm = state.sharedSwitch
      if (!confirm) return
      if (confirm.kind === "subagent") {
        const { batch, items, enabled, requestedHarness } = confirm
        const targets = batch?.targets ?? [{ id: items[0]!.id, enabled, harness: requestedHarness }]
        // Names the agents this question showed, so the engine asks once more if another one reads it by then.
        switchSubagents(targets.map((target) => ({ ...target, told: items.find(({ id }) => id === target.id)?.readers })), Boolean(batch), true)
        return
      }
      if (confirm.batch) {
        // Derive confirmedReaders solely from what the current dialog shows; never carry approvals from an earlier prompt.
        const sendTargets = confirm.batch.targets.map((targetItem) => {
          const matched = confirm.items.find((item) => item.id === targetItem.id && item.requestedHarness === targetItem.harness)
          return matched
            ? {
                ...targetItem,
                confirmedReaders: matched.readers,
                ...(matched.initialReaders ? { confirmedInitialReaders: matched.initialReaders } : {}),
              }
            : targetItem
        })
        runSharedSwitch(
          "hook",
          () => request("packdeck.hooks.toggleMany", { items: sendTargets, singleAgent: true }),
          `${confirm.enabled ? "Enabling" : "Disabling"} ${count(sendTargets.length, "hook")}`,
          { enabled: confirm.enabled, requestedHarness: confirm.requestedHarness, batchTargets: confirm.batch.targets, confirming: true, undo: undoMany("hook", "hook", confirm.batch.targets, confirm.enabled) },
        )
        return
      }
      const item = confirm.items[0]
      if (!item) return
      const hook = hooks.find(({ id }) => id === item.id)
      runSharedSwitch(
        "hook",
        () => request("packdeck.hooks.toggle", {
          id: item.id,
          enabled: confirm.enabled,
          harness: confirm.requestedHarness,
          singleAgent: true,
          confirmedReaders: item.readers,
        }),
        `Switching hook ${item.name} ${confirm.enabled ? "on" : "off"}`,
        // Every agent that reads the file switched with it, so the message names no single agent.
        { enabled: confirm.enabled, requestedHarness: confirm.requestedHarness, confirming: true, undo: undoOne(hookUndoItem(hook, confirm.enabled, confirm.requestedHarness), hook ? hookTitle(hook) : item.name) },
      )
    },
    approveHookPart: (id: string, hash: string, name?: string) =>
      void run(
        () => request("packdeck.part.allow", { id, hash }),
        `Approving hook ${name ?? id}`,
      ),
    denyHookPart: (id: string, name?: string) =>
      void run(
        () => request("packdeck.part.deny", { id }),
        `Revoking approval for ${name ?? id}`,
      ),
    // Without harness, the switch is for every agent that reads the subagent.
    toggleAgentEntity: (id: string, nextEnabled: boolean, harness?: HarnessId) =>
      switchSubagents([{ id, enabled: nextEnabled, ...(harness ? { harness } : {}) }], false),
    toggleAgentsBatch: (items: AgentSwitch[]) => switchSubagents(items, true),
    toggleMcp: (id: string, nextEnabled: boolean, harness?: HarnessId) => {
      const mcp = mcpServers.find((item) => item.id === id)
      const what = mcp?.name ?? id
      const forAgent = harness ? ` for ${labels[harness] ?? harness}` : ""
      void run(
        () => request("packdeck.mcp.toggle", { id, enabled: nextEnabled, ...(harness ? { harness } : {}) }),
        `Switching tool server ${what} ${nextEnabled ? "on" : "off"}${forAgent}`,
        undefined,
        undefined,
        undoOne(mcpUndoItem(mcp, nextEnabled, harness), switchesOneAgent("mcp", mcp?.states, harness) ? `${what}${forAgent}` : what),
      )
    },
    toggleMcpBatch: (items: Array<{ expect?: string; id: string; enabled: boolean; harness?: HarnessId }>, nextEnabled: boolean) => {
      void run(
        () => request("packdeck.mcp.toggleMany", { items }),
        `${nextEnabled ? "Enabling" : "Disabling"} ${count(items.length, "tool server")}`,
        undefined,
        undefined,
        undoMany("mcp", "tool server", items, nextEnabled),
      )
    },
    approveMcpPart: (id: string, hash: string, name?: string) =>
      void run(
        () => request("packdeck.part.allow", { id, hash }),
        `Allowing tool server ${name ?? id}`,
      ),
    denyMcpPart: (id: string, name?: string) =>
      void run(
        () => request("packdeck.part.deny", { id }),
        `Revoking approval for ${name ?? id}`,
      ),
    toggleCommand: (id: string, nextEnabled: boolean) => {
      const cmd = commands.find((item) => item.id === id)
      const what = cmd?.slashName ?? id
      void run(
        () => request("packdeck.commands.toggle", { id, enabled: nextEnabled }),
        `Switching command ${what} ${nextEnabled ? "on" : "off"}`,
        undefined,
        undefined,
        undoOne(commandUndoItem(cmd, nextEnabled), what),
      )
    },
    toggleCommandsBatch: (items: Array<{ expect?: string; id: string; enabled: boolean }>, nextEnabled: boolean) => {
      void run(
        () => request("packdeck.commands.toggleMany", { items }),
        `${nextEnabled ? "Enabling" : "Disabling"} ${count(items.length, "command")}`,
        undefined,
        undefined,
        undoMany("command", "command", items, nextEnabled),
      )
    },
    runDeduplicate: () =>
      void run(async () => {
        const res = await request("packdeck.dedupe", { fix: true })
        const counts = dedupeIssueCounts(res)
        const effects = (res?.applied?.effects ?? []) as string[]
        // What the check could not read may still hold a duplicate.
        const unread = ((res?.warnings ?? []) as DedupeReport["warnings"]).filter(({ code }) => code === "unreadable-path")
        const checked = unread.length ? " in what Packdeck could check" : ""
        const summary = counts.activeDuplicates === 0 && counts.leakedFallbacks === 0
          ? counts.shadowed > 0
            ? `Deduplication applied. Zero active duplicates remain${checked}; ${count(counts.shadowed, "manual on-disk shadow")} left untouched for your review.`
            : `Deduplication complete: no active duplicate loads remain${checked}.`
          : `Deduplication applied. ${count(counts.activeDuplicates, "duplicate load")} and ${count(counts.shadowed, "shadowed item")} remain. Open Home to see why.`
        const unsaid = unread
          .filter((warn) => !warn.inEffects && !effects.some((line) => line.includes(warn.message)))
          .map(({ message }) => message)
        // The notice scrolls in a small window, so what stays in view must be the result and what it could not check.
        return { effects: [summary, ...unsaid, ...effects], commands: res?.applied?.commands ?? [] }
      }, "Running deduplication"),
    setSkillTags: (skillKey: string, nextTags: string[]) =>
      void run(() => request("packdeck.tags.set", { key: skillKey, tags: nextTags }), "Updating tags"),
    batchTags: (keys: string[], ops: { add?: string[]; remove?: string[]; set?: string[] }) =>
      void run(() => request("packdeck.tags.batch", { keys, ...ops }), "Updating tags"),
    toggleSkill: (pack: string, name: string, relativePath?: string) => {
      const folder = installed.find((item) => item.packId === pack && item.relativePath === (relativePath ?? name))
      // A moved folder no found agent reads goes back by its own path and for no agent in particular: a named agent
      // that is gone is refused, and a switch by name could put back another copy with the same name.
      if (folder && restorable(folder)) {
        void run(
          () => request("packdeck.installed.toggle", { pack, path: folder.relativePath, enabled: true }),
          `Switching ${name} on`,
        )
        return
      }
      if (grokOnly(packFor(pack))) {
        const match = installed.find((item) => item.packId === pack && item.name === name && (!relativePath || item.relativePath === relativePath))
        const rel = relativePath ?? match?.relativePath ?? name
        const nextEnabled = !enabled(pack, name)
        // For every agent: the desktop app reads this folder too, and one agent's switch would leave the skill on there.
        void run(
          () => request("packdeck.installed.toggle", { pack, path: rel, enabled: nextEnabled }),
          `Switching ${name} ${nextEnabled ? "on" : "off"}`,
        )
        return
      }
      const nextEnabled = !enabled(pack, name, undefined, relativePath)
      if (folder && !nextEnabled && askBeforeOff(folder)) return
      // An agent that already differed from the rest would not get its own setting back, so no Undo is offered then.
      const uniform = enabled.active.every((agent) => enabled(pack, name, agent, relativePath) !== nextEnabled)
      void run(
        () => request("packdeck.skill.switch", { name, pack, enabled: nextEnabled }),
        `Switching ${name} ${nextEnabled ? "on" : "off"}`,
        uniform ? { text: `${name} is ${nextEnabled ? "on" : "off"}`, back: { skill: { pack, name, relativePath, installed: false }, enabled: !nextEnabled } } : undefined,
        (data) => skillSwitchedText(name, nextEnabled, [], agents, data),
      )
    },
    // One agent's switch for a skill in a pack. The skill's own switch stays as it is for every other agent.
    toggleSkillFor: (pack: string, name: string, harness: HarnessId, nextEnabled: boolean) =>
      void run(
        () => request("packdeck.skill.switchMany", { items: [{ name, packId: pack, harness, enabled: nextEnabled }] }),
        `Switching ${name} ${nextEnabled ? "on" : "off"} for ${labels[harness] ?? harness}`,
      ),
    togglePack: (pack: string, nextEnabled: boolean) => {
      const p = packFor(pack)
      const title = p ? packTitle(p) : pack
      void run(() => request("packdeck.pack.switch", { pack, enabled: nextEnabled }), `Switching ${title} ${nextEnabled ? "on" : "off"}`)
    },
    allPacksOff: () => set({ confirmOff: "skills" }),
    allProfilesOff: () => set({ confirmOff: "profiles" }),
    toggleInstalled: (pack: string, path: string, nextEnabled: boolean, harness?: HarnessId | "all", anyway = false) => {
      const match = installed.find((item) => item.packId === pack && item.relativePath === path)
      if (match && !nextEnabled && !anyway && askBeforeOff(match, harness)) return
      const what = match?.name ?? path
      const forAgent = harness && harness !== "all" ? ` for ${labels[harness] ?? harness}` : ""
      const switchable = match?.states.filter((item) => item.canToggle || (anyway && item.offAnyway)) ?? []
      const uniform = !harness && switchable.length > 0 && switchable.every((item) => (item.status === "on" || item.status === "custom-external") !== nextEnabled)
      const givers = profiles.filter((p) => p.on && memberSkills(p).some((skill) => skill.name === what && enabled(skill.packId, skill.name, undefined, skill.relativePath))).map((p) => p.name)
      void run(
        () => request("packdeck.installed.toggle", { pack, path, enabled: nextEnabled, ...(harness ? { harness } : {}), ...(anyway ? { anyway } : {}) }),
        `Switching ${what} ${nextEnabled ? "on" : "off"}${forAgent}`,
        uniform ? { text: `${what} is ${nextEnabled ? "on" : "off"}`, back: { skill: { pack, name: what, relativePath: path, installed: true }, enabled: !nextEnabled } } : undefined,
        (data) => skillSwitchedText(what, nextEnabled, givers, agents, data),
      )
    },
    toggleSkillsBatch: (
      switchedItems: Array<{ expect?: string; packId: string; relativePath: string; name: string; harness?: HarnessId }>,
      leftOutItems: Array<{ packId: string; relativePath: string; harness?: HarnessId }>,
      libraryItems: Array<{ expect?: string; name: string; packId: string; harness?: HarnessId }>,
      nextEnabled: boolean,
    ) => {
      const back: SkillBatchUndoTarget = { installed: [], library: [], enabled: !nextEnabled }
      const place = (item: { packId: string; relativePath: string }) => `${item.packId}:${item.relativePath}`
      const names = new Map(switchedItems.map((item) => [place(item), item.name]))
      void run(async () => {
        const effects: string[] = []
        const commands: Array<{ code: number; command: string; stderr?: string; stdout?: string }> = []
        const switched = new Set<string>()
        const collect = (res: any) => {
          const value = res?.report ?? res
          for (const e of (value?.effects ?? []) as string[]) {
            if (!effects.includes(e)) effects.push(e)
          }
          for (const c of (value?.commands ?? []) as Array<{ code: number; command: string; stderr?: string; stdout?: string }>) {
            commands.push(c)
          }
          for (const id of (value?.switched ?? []) as string[]) switched.add(id)
        }
        const installedItems = [...switchedItems.map(({ name: _name, ...item }) => item), ...leftOutItems]
        if (installedItems.length) {
          const result = await request("packdeck.installed.toggleMany", { items: installedItems, enabled: nextEnabled })
          collect(result)
          back.installed = ((result.changedSkills ?? []) as Array<{ packId: string; relativePath: string }>).map((item) => ({ ...item, name: names.get(place(item)) ?? item.relativePath }))
        }
        if (libraryItems.length) {
          try {
            const result = await request("packdeck.skill.switchMany", {
              items: libraryItems.map((item) => ({ ...item, enabled: nextEnabled })),
            })
            collect(result)
            back.library = result.changedSkills ?? []
          } catch (error) {
            if (!installedItems.length) throw error
            const done = [...new Set(switchedItems.filter((item) => switched.has(place(item))).map((item) => item.name))]
            const agent = switchedItems[0]?.harness
            const already = done.length
              ? `${done.join(", ")} ${done.length === 1 ? "is" : "are"} now ${nextEnabled ? "on" : "off"}${agent ? ` for ${labels[agent] ?? agent}` : ""}, but the selected library skills did not switch: `
              : ""
            return { effects, commands, refusal: `${already}${(error as Error)?.message || String(error)}` }
          }
        }
        return { effects, commands }
      }, `${nextEnabled ? "Enabling" : "Disabling"} ${count(switchedItems.length + leftOutItems.length + libraryItems.length, "skill")}`,
      undefined,
      undefined,
      () => {
        const total = back.installed.length + back.library.length
        if (!total) return undefined
        return { text: `Switched ${nextEnabled ? "on" : "off"} ${count(total, "skill")}`, back: { skillsBatch: back } }
      })
    },
    readDraftFile: (file: string) => {
      const r = state.reader
      if (!r || (r.kind && r.kind !== "skill") || !r.draft) return
      const id = r.draft
      read({ file }, async () => {
        const result = await request("packdeck.draft.read", { id, file })
        return { text: typeof result.text === "string" ? result.text : "", skillDetails: result.skillDetails }
      })
    },
    openReader: (pack: string, skill: string, relativePath?: string, skillKey?: string, studioKey?: string) => {
      const resolvedRel = relativePath
        ?? packFor(pack)?.skills.find((s) => s.name === skill)?.relativePath
        ?? installed.find((i) => i.packId === pack && i.name === skill)?.relativePath
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a skill." })
        return
      }
      rememberTrigger()
      const source = { pack, skill, studioKey, ...(resolvedRel ? { relativePath: resolvedRel } : {}) }
      if (pack === SAVED_COPY_PACK_ID) {
        readSeq.current++
        set({
          reader: { kind: "skill", ...source, ...(skillKey ? { key: skillKey } : {}), from: state.view },
          files: [], file: "", text: null, skillDetails: null, readerError: "", readerRefreshing: false,
          hookRead: null, agentRead: null, mcpRead: null, commandRead: null,
        })
        return
      }
      read({
        reader: { kind: "skill", ...source, ...(skillKey ? { key: skillKey } : {}), from: state.view },
        files: [], file: "", hookRead: null, agentRead: null, mcpRead: null, commandRead: null,
      }, () => readSkill(source), true)
    },
    // Reads the open skill again once files on disk moved. When its first file cannot be read, a text on show stays; a
    // reason on show gives way to the current one, with the current list.
    rereadSkill: () => {
      const open = currentReader.current
      if (!open || (open.kind && open.kind !== "skill") || open.draft || open.pack === SAVED_COPY_PACK_ID) return
      const seq = readSeq.current
      const { pack, skill, studioKey, relativePath } = open
      void readSkill({ pack, skill, studioKey, ...(relativePath ? { relativePath } : {}) }).then(
        (result) => { if (readSeq.current === seq) set((s) => result.readerError && !s.readerError ? {} : result) },
        () => undefined,
      )
    },
    openHookInspector: (hookId: string) => {
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a hook." })
        return
      }
      rememberTrigger()
      const seq = ++readSeq.current
      set({
        reader: { kind: "hook", hookId, key: `hook:${hookId}`, from: state.view },
        files: [],
        file: "",
        text: null,
        hookRead: null,
        openHook: state.data?.hooks?.find((item) => item.id === hookId) ?? null,
        agentRead: null,
        mcpRead: null,
        commandRead: null,
        readerError: "",
      })
      void request("packdeck.hooks.read", { id: hookId }).then(
        (hookRead: HookSourceRead) => {
          if (readSeq.current !== seq) return
          set({ hookRead, openHook: hookRead.hook, text: hookRead.content, file: hookRead.hook.relativePath || hookRead.hook.sourceFile, readerError: "" })
        },
        (error: unknown) => {
          if (readSeq.current !== seq) return
          const msg = (error as Error)?.message || String(error)
          set({ readerError: msg, hookRead: null, text: "" })
        },
      )
    },
    openAgentInspector: (agentId: string) => {
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a subagent." })
        return
      }
      rememberTrigger()
      const seq = ++readSeq.current
      set({
        reader: { kind: "agent", agentId, key: `agent:${agentId}`, from: state.view },
        files: [],
        file: "",
        text: null,
        hookRead: null,
        agentRead: null,
        mcpRead: null,
        commandRead: null,
        readerError: "",
      })
      void request("packdeck.agents.read", { id: agentId }).then(
        (agentRead: AgentSourceRead) => {
          if (readSeq.current !== seq) return
          set({ agentRead, text: agentRead.content, file: agentRead.agent.relativePath || agentRead.agent.sourceFile, readerError: "" })
        },
        (error: unknown) => {
          if (readSeq.current !== seq) return
          const msg = (error as Error)?.message || String(error)
          set({ readerError: msg, agentRead: null, text: "" })
        },
      )
    },
    openMcpInspector: (mcpId: string, section?: "config") => {
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a tool server." })
        return
      }
      rememberTrigger()
      const seq = ++readSeq.current
      const cached = (state.data?.mcpServers ?? []).find((m) => m.id === mcpId)
      if (cached) {
        const mcpRead = mcpPreviewFromRecord(cached)
        set({
          reader: { kind: "mcp", mcpId, section, key: `mcp:${mcpId}`, from: state.view },
          files: [],
          file: cached.relativePath || cached.sourceFile,
          text: mcpRead.content,
          hookRead: null,
          agentRead: null,
          mcpRead,
          commandRead: null,
          readerError: "",
        })
        return
      }
      set({
        reader: { kind: "mcp", mcpId, section, key: `mcp:${mcpId}`, from: state.view },
        files: [],
        file: "",
        text: null,
        hookRead: null,
        agentRead: null,
        mcpRead: null,
        commandRead: null,
        readerError: "",
      })
      void request("packdeck.mcp.read", { id: mcpId }).then(
        (mcpRead: McpSourceRead) => {
          if (readSeq.current !== seq) return
          set({ mcpRead, text: mcpRead.content, file: mcpRead.mcp.relativePath || mcpRead.mcp.sourceFile, readerError: "" })
        },
        (error: unknown) => {
          if (readSeq.current !== seq) return
          const msg = (error as Error)?.message || String(error)
          set({ readerError: msg, mcpRead: null, text: "" })
        },
      )
    },
    openCommandInspector: (commandId: string) => {
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a command." })
        return
      }
      rememberTrigger()
      const seq = ++readSeq.current
      set({
        reader: { kind: "command", commandId, key: `command:${commandId}`, from: state.view },
        files: [],
        file: "",
        text: null,
        hookRead: null,
        agentRead: null,
        mcpRead: null,
        commandRead: null,
        readerError: "",
      })
      void request("packdeck.commands.read", { id: commandId }).then(
        (commandRead: CommandSourceRead) => {
          if (readSeq.current !== seq) return
          set({ commandRead, text: commandRead.content, file: commandRead.command.relativePath || commandRead.command.sourceFile, readerError: "" })
        },
        (error: unknown) => {
          if (readSeq.current !== seq) return
          const msg = (error as Error)?.message || String(error)
          set({ readerError: msg, commandRead: null, text: "" })
        },
      )
    },
    // The mod itself is in state.mods: Packdeck never reads the code it names.
    openModInspector: (modId: string) => {
      if (!viewOn(state.data, "inspector")) {
        set({ notice: "The panel beside the list is switched off in Plugins. Switch view:inspector on to open a mod." })
        return
      }
      rememberTrigger()
      readSeq.current++
      set({
        reader: { kind: "mod", modId, key: `mod:${modId}`, from: state.view },
        files: [], file: "", text: null, hookRead: null, agentRead: null, mcpRead: null, commandRead: null, readerError: "",
      })
    },
    openDraftFiles: (id: string, title: string) => {
      read({
        reader: { kind: "skill", pack: "", skill: title, draft: id, from: state.view },
        files: [], file: "", hookRead: null, agentRead: null, mcpRead: null, commandRead: null,
      }, async () => {
        const { files } = await request("packdeck.draft.read", { id }) as { files: string[] }
        const file = files.find((f) => /(?:^|\/)SKILL\.md$/.test(f)) ?? files[0] ?? ""
        return readFirst(files, file, () => request("packdeck.draft.read", { id, file }))
      })
    },
    closeReader: () => {
      readSeq.current++
      focus.current = { ...(readerTrigger.current ?? { node: null, key: null }), orHeading: true }
      readerTrigger.current = null
      set({ reader: null, sharedSwitch: null, hookRead: null, openHook: null, agentRead: null, mcpRead: null, commandRead: null })
    },
    openTerminalTest: (target: TerminalTestTarget) => {
      set({ terminalTarget: target })
    },
    closeTerminalTest: () => {
      set({ terminalTarget: null })
    },
    // Create opens on its composer, or on a thread.
    studio: (compose?: Compose) => set((s) => {
      const nextCompose = compose ?? s.compose
      const mappedJob: Exclude<CreateJob, "unclear"> | null =
        compose === "build-skill" ? "build-skill"
        : compose === "build-plugin" ? "build-plugin"
        : compose === "mix" ? "mix"
        : compose === "review" ? "check-pack"
        : compose === "organize" ? "tidy"
        : compose === "ask" ? "ask"
        : null
      const keepSession = compose === undefined && s.createSession.text.trim() !== ""
      return {
        view: "studio",
        thread: "",
        compose: nextCompose,
        reader: null,
        confirmPack: "",
        sharedSwitch: null,
        createSession: keepSession
          ? s.createSession
          : {
              ...emptyCreateSession(nextCreateExample(s.createSession.exampleIndex)),
              jobOverride: mappedJob,
              jobOverrideText: compose === "organize" ? "Tidy my skills" : null,
              mixSetupOpen: compose === "mix",
              mixReady: false,
              ...(compose === "organize" ? { text: "Tidy my skills", requestOpen: true } : {}),
            },
      }
    }),
    openThread: (id: string) => set({ view: "studio", thread: id, openThreadRequest: false, reader: null, sharedSwitch: null }),
    // Staging a link and cancelling it run beside other requests, so the list is read again on their own answers.
    refreshDrafts: async () => { try { set({ drafts: await request("packdeck.draft.list") }) } catch { /* the next request reads it again */ } },
    refreshAfterSwitchRefusal: async (error: unknown): Promise<never> => {
      await actions.readAfterRefusal()
      throw error
    },
    // A folder can close during a switch. Commit the new reading before run draws the refusal, even without a file
    // notification. If the read also fails, keep the switch's error and don't claim the preview is current.
    readAfterRefusal: async (): Promise<boolean> => {
      const data = await requestSnapshot().catch(() => null)
      if (!data) return false
      set((s) => applySnapshotPatch(s, { data, ...(data.partSummaries ? { parts: data.partSummaries, partsError: "" } : {}) }))
      return true
    },
    loadRoutes,
    updateAsk,
    refreshAsk,
    refreshSendHistory,
    updatePlan,
    refreshPlan,
    // Ctrl+J and Ask Packdeck: the dock beside the view, or Create's Ask Packdeck thread, as Settings chose.
    toggleAskPackdeck: () => {
      if (!viewOn(state.data, "ask-packdeck")) {
        set({ notice: "Ask Packdeck is switched off in Plugins; switch view:ask-packdeck on to use it" })
        return
      }
      if (state.data?.askPanel === "studio") {
        if (!viewOn(state.data, "studio")) {
          set({ notice: "Create is switched off in Plugins; switch view:studio on, or dock Ask Packdeck in Settings" })
          return
        }
        set({ view: "studio", thread: "", compose: "plan", reader: null, confirmPack: "", askDock: false })
        return
      }
      // The panel stands where the dock would, so the first press brings the dock out from behind it.
      set((s) => (s.reader && !("draft" in s.reader && s.reader.draft) ? { reader: null, askDock: true } : { askDock: !s.askDock }))
    },
    keepPlan: async (current: PlanConversation) => {
      updatePlan({ current, shown: null, text: "", pasted: "" })
      await refreshPlan()
    },
    sendPlan: async (route: SendRoute) => {
      const { current, shown, text } = state.plan
      if (!shown || state.sending.plan) return
      const active = beginSend("plan", route, "plan", shown.sha256)
      let outcome: SendOutcome
      try {
        const result = await request("packdeck.plan.send", { agent: route.agent, conversation: current?.id ?? null, text, request: shown.sha256, send: active.send })
        outcome = result.status === "stale-preview" ? result : { status: "checked", value: result.conversation }
      } catch (error) {
        outcome = failedSend(active.send, error)
      }
      await finishSend(active, outcome, { shown })
    },
    keepAsk: async (current: AskConversation) => {
      updateAsk({ current, shown: null, text: "", attachment: "", pasted: "" })
      await refreshAsk()
    },
    sendAsk: async (
      route: SendRoute,
      override?: { current?: AskConversation | null; shown?: AskRequest; text?: string; library?: boolean; attachment?: string },
    ) => {
      const current = override && "current" in override ? (override.current ?? null) : state.ask.current
      const shown = override?.shown ?? state.ask.shown
      const text = override?.text ?? state.ask.text
      const library = override?.library ?? state.ask.library
      const attachment = override?.attachment ?? state.ask.attachment
      if (!shown || state.sending.ask) return "failed" as const
      const active = beginSend("ask", route, "ask", shown.sha256)
      let outcome: SendOutcome
      try {
        const result = await request("packdeck.ask.send", { agent: route.agent, conversation: current?.id ?? null, text, library, attachment: attachment || undefined, request: shown.sha256, send: active.send })
        outcome = result.status === "stale-preview" ? result : { status: "checked", value: result.conversation }
      } catch (error) {
        outcome = failedSend(active.send, error)
      }
      await finishSend(active, outcome, { shown })
      return outcome.status === "checked" ? ("checked" as const) : outcome.status === "stale-preview" ? ("stale-preview" as const) : ("failed" as const)
    },
    // The engine checks the Send against the SHA-256 of the request shown before contacting a route.
    send: async (id: string, message: { sha256: string; kind?: string; revision?: string; ask?: { text?: string; fix?: boolean; revise?: boolean; review?: string } }, route: SendRoute, code?: { route: string; destination: string }) => {
      if (state.sending[id]) return false
      const active = beginSend(id, route, "draft", message.sha256, message.kind ?? "")
      let outcome: SendOutcome
      let notes: string[]
      try {
        const { text, fix, revise, review } = message.ask ?? {}
        notes = (await requestWithNotes("packdeck.send", { id, ...(code ?? { agent: route.agent }), request: message.sha256, ...(message.revision === undefined ? {} : { revision: message.revision }), ...(text === undefined ? {} : { text }), ...(fix ? { fix } : {}), ...(revise ? { revise } : {}), ...(review ? { review } : {}), send: active.send })).notes
        outcome = { status: "checked" }
      } catch (error) {
        notes = notesOf(error)
        outcome = failedSend(active.send, error)
      }
      await finishSend(active, outcome, { notes })
      return outcome.status === "checked"
    },
    sendOrganizer: async (sha256: string, snapshot: string, page: number, route: SendRoute) => {
      if (state.sending.organizer) return null
      const active = beginSend("organizer", route, "organizer", sha256, "", { snapshot, page })
      let outcome: SendOutcome
      let result: OrganizerSendResult | null = null
      let notes: string[]
      try {
        const answer = await requestWithNotes("packdeck.organize.send", { agent: route.agent, request: sha256, snapshot, page, send: active.send })
        result = answer.value
        notes = answer.notes
        outcome = { status: "checked", value: result }
      } catch (error) {
        notes = notesOf(error)
        const failure = failedSend(active.send, error)
        outcome = failure.status === "failed" && /library changed/.test(failure.message) ? { ...failure, stale: true } : failure
      }
      await finishSend(active, outcome, { notes })
      return result
    },
    // Improve and Fork copy a skill into a new thread; the original is never written.
    improve: (pack: string, skill: string, relativePath: string | undefined, mode: "improve" | "fork", name?: string, studioKey?: string) => void run(async () => {
      try {
        const draft = await request("packdeck.draft.improve", { pack, skill, studioKey, ...(relativePath ? { relativePath } : {}), mode, ...(name ? { name } : {}) })
        set({ view: "studio", thread: draft.id, reader: null, copyFailed: null })
      } catch (error) {
        set({ copyFailed: { pack, skill, studioKey, ...(relativePath ? { relativePath } : {}), mode } })
        throw error
      }
    }, mode === "fork" ? `Forking ${skill}` : `Improving ${skill} with AI`),
    answerPermission: (id: string, number: number, option: string) => {
      const sending = state.sending[id]
      if (!sending) return
      void request("packdeck.send.permission", { send: sending.send, number, option }).then(
        (result) => {
          if (!mounted.current || !result?.answered) return
          set((s) => {
            const now = s.sending[id]
            if (now?.send !== sending.send || now.permission?.number !== number) return {}
            return { sending: { ...s.sending, [id]: { ...now, permission: null } } }
          })
        },
        (error) => { if (mounted.current) set({ error: (error as Error)?.message || String(error) }) },
      )
    },
    cancelSend: (id: string) => {
      const sending = state.sending[id]
      if (!sending) return
      cancelled.current.add(sending.send)
      set((s) => (s.sending[id]?.send === sending.send ? { sending: { ...s.sending, [id]: { ...sending, cancelling: true } } } : {}))
      void request("packdeck.send.cancel", { send: sending.send }).catch(() => undefined)
    },
    // Connect shows the sign-in at once, then its link or code when the engine answers; the wait answers when the
    // browser sign-in finishes, fails or is cancelled, and the routes are read again either way.
    connect: async (route: string, label: string) => {
      if (state.signIn) return
      set({ error: "", notice: "", signIn: { route, label, session: null, portBusy: false, cancelling: false, event: null } })
      let session: string
      try {
        const started = await request("packdeck.account.connect", { route })
        session = started.session
        set((s) => (s.signIn?.route === route ? { signIn: { ...s.signIn, session, event: started.event, portBusy: started.portBusy } } : {}))
      } catch (error) {
        set({ signIn: null, error: (error as Error)?.message || String(error) })
        return
      }
      const done: Partial<State> = { signIn: null }
      try {
        const result = await request("packdeck.account.connect.wait", { session })
        done.notice = `Connected ${label}${result?.account ? ` as ${result.account}` : ""}.`
      } catch (error) {
        if (signInCancelled.current.has(session)) done.notice = `${label} sign-in cancelled. No account was saved.`
        else done.error = (error as Error)?.message || String(error)
      } finally {
        signInCancelled.current.delete(session)
        set(done)
        void loadRoutes(true)
      }
    },
    cancelSignIn: () => {
      const session = state.signIn?.session
      if (!session) return
      signInCancelled.current.add(session)
      set((s) => (s.signIn ? { signIn: { ...s.signIn, cancelling: true } } : {}))
      void request("packdeck.account.connect.cancel", { session }).catch(() => undefined)
    },
    pasteSignIn: (address: string) => {
      const session = state.signIn?.session
      if (!session) return
      void request("packdeck.account.connect.paste", { session, address: address.trim() }).catch((error) => set({ error: (error as Error)?.message || String(error) }))
    },
    startCreate: () => set({ reader: null, create: true, name: "", error: "" }),
    cancelCreate: () => {
      set({ create: false, name: "", ...(state.error === "Enter a profile name." ? { error: "" } : {}) })
    },
    startAdd: () => set({ addOpen: true, addThread: "", reader: null }),
    startCaptureProfile: () => set({ view: "profiles", captureProfileOpen: true, profileOpen: "", create: false, reader: null }),
    scan: () => void run(async () => { forgetDescriptions(); const result = await request("packdeck.scan"); set((s) => ({ view: "skills", ...openType(s, "skills"), selectedKeys: [], reader: null })); return result }, "Scanning agent skill folders"),
    refresh: () => void run(async () => { forgetDescriptions(); return await request("packdeck.scan") }, "Refreshing and scanning agent skill folders"),
  }

  // Cached rows and commands must dispatch through the last committed snapshot, even when their labels did not change.
  const latestActions = React.useRef(actions)
  React.useLayoutEffect(() => { latestActions.current = actions })
  const hasData = React.useRef(false)
  hasData.current = state.data !== null
  const trayModalOpen = React.useRef(false)
  trayModalOpen.current = Boolean(state.profileImpact || state.confirmOff || state.sharedSwitch)
  const deferredTrayCommands = React.useRef<TrayCommand[]>([])
  const trayPendingReady = React.useRef<Promise<void>>(Promise.resolve())
  const dispatchTrayCommand = React.useCallback((command: TrayCommand) => {
    if (command.kind === "confirmOff") {
      set({ confirmOff: "profiles" })
    } else if (command.kind === "failed") {
      set((s) => ({ ...s, error: command.message, notice: joinNotices(command.notes?.join("\n"), s.notice) }))
    } else if (command.kind === "openSend") {
      set((s) => sendViewPatch(command, s.data, s.drafts, s))
    } else if (command.kind === "toggle") {
      latestActions.current.toggleProfile(command.name, command.enabled, command.preview, command.notes)
    } else {
      latestActions.current.useProfile(command.name, command.exclusive, command.preview, command.notes)
    }
  }, [set])
  React.useEffect(() => {
    const bridge = window.packdeckTray
    if (!bridge) return
    let active = true
    const handle = (command: TrayCommand) => {
      if (!active) return
      if (busy.current || !hasData.current || trayModalOpen.current) {
        deferredTrayCommands.current.push(command)
        return
      }
      dispatchTrayCommand(command)
    }
    const offCommand = bridge.onCommand(handle)
    trayPendingReady.current = bridge.takePending().then((queued) => {
      for (const command of queued) handle(command)
    }).catch((error) => {
      if (active) set({ error: error instanceof Error ? error.message : String(error) })
    })
    return () => {
      active = false
      offCommand()
    }
  }, [dispatchTrayCommand])
  React.useEffect(() => {
    if (state.busy || !state.data || state.profileImpact || state.confirmOff || state.sharedSwitch || deferredTrayCommands.current.length === 0) return
    // Dispatch outside React's effect pass so set and run's flushSync updates flush immediately.
    const timer = setTimeout(() => {
      if (busy.current || !hasData.current || trayModalOpen.current || deferredTrayCommands.current.length === 0) return
      const next = deferredTrayCommands.current.shift()!
      dispatchTrayCommand(next)
    }, 0)
    return () => clearTimeout(timer)
  }, [state.busy, state.data, state.profileImpact, state.confirmOff, state.sharedSwitch, dispatchTrayCommand])
  const modsAsked = React.useRef<{ data: Snapshot; generation: number } | null>(null)
  const readMods = React.useCallback((data: Snapshot, generation: number) => {
    if (modsAsked.current?.data === data && modsAsked.current.generation === generation) return
    const asked = modsAsked.current = { data, generation }
    void request("packdeck.mods.list").then(
      ({ mods, unseen }): ModsRead => ({ list: modRecords(mods), unseen, error: "" }),
      (error: unknown): ModsRead => ({ list: [], unseen: [], error: error instanceof Error ? error.message : String(error) }),
    ).then((mods) => { if (modsAsked.current === asked) set({ mods }) })
  }, [set])
  const descriptionStore = React.useMemo(() => ({ descriptions: descriptions.current, subscribeDescriptions }), [subscribeDescriptions])
  return {
    state, set, keep, run, showLastLibrary, actions, latestActions, librarySearch, getCatalog, wantMany, forgetDescriptions, generation, readMods, descriptionStore,
    agents, labels, profiles, profilesError, bindings, bindingsError, packs, installed, hooks, subagents, mcpServers, commands, parts, partsError, dedupe, skillsLoaded: state.data?.skillsLoaded, getSkillDuplicates, tags, packFor, profileFor, target, memberSkills, enabled, clashes, allClashes, needs, needsProfilePreview, undoOf, recentRoutes,
  }
}

export type Panel = ReturnType<typeof usePanelState>
const PanelContext = React.createContext<Panel | null>(null)
const DescriptionContext = React.createContext<Panel["descriptionStore"] | null>(null)
export function PanelProvider({ children }: { children: React.ReactNode }) {
  const panel = usePanelState()
  // The first snapshot is asked for after the first drawing, outside the effect, because run draws as it goes.
  React.useEffect(() => { const timer = setTimeout(() => { void panel.run(async () => undefined, "Loading library…"); void panel.showLastLibrary() }); return () => clearTimeout(timer) }, [])
  return (
    <PanelContext.Provider value={panel}>
      <AgentContext.Provider value={panel.agents}>
        <DescriptionContext.Provider value={panel.descriptionStore}>{children}</DescriptionContext.Provider>
      </AgentContext.Provider>
    </PanelContext.Provider>
  )
}
// The description a Library row shows for a skill, once its read has answered.
export function useDescription(pack: string, skill: string, relativePath?: string, studioKey?: string): string | undefined {
  const { descriptions, subscribeDescriptions } = React.useContext(DescriptionContext)!
  const id = descriptionKey({ pack, skill, relativePath, studioKey })
  const subscribe = React.useCallback((listener: () => void) => subscribeDescriptions(id, listener), [subscribeDescriptions, id])
  return React.useSyncExternalStore(subscribe, () => descriptions.get(id))
}

// The mods, read again with each library reading while a screen that wants them is open. Screens open together share one read.
export function useMods(wanted = true): ModsRead | null {
  const { state: { data, mods }, readMods, generation } = usePanel()
  React.useEffect(() => { if (wanted && data) readMods(data, generation) }, [wanted, data, generation, readMods])
  return mods
}

export function usePanel(): Panel {
  const panel = React.useContext(PanelContext)
  if (!panel) throw new Error("usePanel must be used inside PanelProvider")
  return panel
}
