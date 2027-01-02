import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Finding } from "./checks.ts";
import { assertCommandsStopped } from "./command-records.ts";
import { closedFolderCliCode, couldNotOpen, isLeftOut, leftOutAt, type ClosedFolder } from "./closed-folders.ts";
import { credentialIn } from "./draft-requests.ts";
import { agentRegistry, manifestPlugin, storedAgent } from "./agent-plugins.ts";
import { checkedLogo, logoHash, logoPath, readLogo, saveLogo } from "./agent-logo.ts";
import { manifestParents, parseManifest, resolveManifest, type Manifest } from "./agent-manifest.ts";
import { HARNESSES, agentName, reloadLine } from "./harness-registry.ts";
import { withPresentAgents } from "./harnesses.ts";
import { insideSource, linkedTargets, packDir, pluginSlug, resolvedPlace, sameResolvedDirectory, underResolved } from "./paths.ts";
import { skillTextFile } from "./skills.ts";
import { forgetInstalls } from "./agent-installs.ts";
import { checkWriteRoute, heldFile, heldFolder, heldIn, onPluginRebound, onPluginReturned, pluginExpectedDigest, preparePluginCopy, treeDigests, pluginRecoveryPending, foldersAwaitingCleanup, replacePluginPath, waitingRecord, watchPluginCopy, withPluginWrites } from "./plugin-writes.ts";
import { removeTree } from "./remove-tree.ts";
import { listPrompts, getPrompt, promptPlaceholders, UNTRUSTED_SENTENCE } from "./prompts.ts";
import { normalizePath } from "./harness-state.ts";
import { isStrictDescendant } from "./quarantine.ts";
import { capture, digest, isSettingsTarget, putBack, putBackSettings, savedCopy, type Saved, type Target } from "./snapshot.ts";
import { assertCanAdd, checkImportSlot, checkPackSlot, isSkillMember, loadSwitches, PackdeckError, publicationHome, retireInventory, loadQuarantine, profileSkills, recordedName, rootSkills, samePackSlot, scanRoot, skillRealFolder, withoutGoneSkills, type HeldNames, type SlotCheck } from "./store.ts";
import { atomicWrite, lockedWriteHome } from "./transaction.ts";
import type { ProfileOutcome, undoNativeOwnership } from "./apply.ts";
import { boundDigest, type Bound, type ShownChecks } from "./shown-checks.ts";
import { CREW_ID, CREW_LABEL, CREW_DETAIL } from "./crew-reader-contract.ts";
import { switchClashes } from "./profile-preview-rule.ts";
import type { Homes, QuarantineEntry, ApplyReport, Clash, PackRecord, Profile, ProfileMember, SkillRecord, SkillRoot, StateFile } from "./types.ts";

// One list of everything Packdeck is made of, kept in plugins.json. Built-in parts register from the tables below
// every time the list is read, so a part this version adds appears with its default and a part the file names that this
// version does not know is kept as written. Packs and profiles come from the library and are never stored here.

export type PluginKind = "agent" | "link-source" | "warning" | "route" | "prompt" | "view" | "pack" | "profile" | "core";
export type PluginOrigin = "built-in" | "installed" | "link" | "folder" | "ai" | "manifest";

export interface Plugin {
  id: string;
  kind: PluginKind;
  name: string;
  origin: PluginOrigin;
  enabled: boolean;
  settings: Record<string, string>;
  locked: boolean;
  detail?: string;
  manifest?: Manifest;
  removed?: boolean;
  logo?: string;
}

export const PLUGINS_FILE = "plugins.json";
export const HISTORY_FILE = "plugin-history.json";
// How many applied sets History keeps; a set older than this can no longer be undone.
export const HISTORY_KEEP = 20;
export const MAX_OPERATIONS = 200;

type Registered = Omit<Plugin, "enabled" | "settings" | "origin" | "locked"> & { locked?: boolean };

// Every harness Packdeck lists, from the shared registry; the folder-only "custom" entry is no agent.
const AGENTS: Array<[string, string]> = HARNESSES.filter((spec) => spec.id !== "custom").map((spec) => [spec.id, spec.label]);

const LINK_SOURCES: Array<[string, string, string]> = [
  ["github", "GitHub repository", "github.com repositories, folders and SKILL.md links, and owner/repo"],
  ["git", "Git repository", "any other public https Git repository"],
  ["archive", "Archive", ".zip, .tar.gz and .tgz links"],
  ["skill-file", "SKILL.md link", "a link straight to a skill.md file"],
  ["skills-sh", "skills.sh", "skills.sh owner, repository and skill links"],
  ["well-known", "Site index", "a site's .well-known agent skills index"],
  ["marketplace", "Marketplace file", "a marketplace.json link"],
  ["folder", "Local folder", "a folder on this computer"],
];

// The warnings Packdeck's checks raise. A hook or tool server warning goes with the typed yes those need, so it is
// locked on: muting it would hide what the person is asked to approve.
const WARNINGS: Array<[string, string, boolean]> = [
  ["script", "Script an agent could run", false],
  ["approval-bypass", "Wording that skips approval", false],
  ["network-command", "Network command", false],
  ["pipe-to-shell", "Download piped to a shell", false],
  ["encoded-string", "Long encoded string", false],
  ["secret-path", "Place where secrets are kept", false],
  ["fake-prerequisite", "Install step presented as a prerequisite", false],
  ["hidden-comment", "Hidden HTML comment", false],
  ["broad-allowed-tools", "Broad allowed tools", false],
  ["hook", "Hook that runs on its own", true],
  ["tool-server", "Tool server that connects out", true],
];

const ROUTES: Array<[string, string]> = [
  ["codex", "Codex"],
  ["grok", "Grok Build"],
  ["claude-code", "Claude Code"],
  ["antigravity", "Antigravity"],
];

const VIEWS: Array<[string, string]> = [
  ["profiles", "Profiles"],
  ["skills", "Skills"],
  ["studio", "AI Studio"],
  ["settings", "Settings"],
  ["mix-with-ai", "Mix with AI"],
  ["command-palette", "Command palette"],
  ["ask-packdeck", "Ask Packdeck"],
  ["inspector", "Inspector drawer"],
  // The way back to everything switched off, so it is never switched off itself.
  ["plugins", "Plugins"],
];

const CORE: Array<[string, string, string]> = [
  ["library", "Library and write lock", "the library folder, its single writer and every file it keeps"],
  ["journal", "Settings journal and Restore", "what Packdeck changed in each agent's settings and the way back"],
  ["blockers", "Blocking checks", "the checks that refuse to save files"],
  ["consent", "Your yes and Save", "the typed yes for hooks and tool servers, and Save for drafts"],
];

export function builtins(): Plugin[] {
  const make = (id: string, kind: PluginKind, name: string, detail: string | undefined, locked = false): Plugin => ({ id, kind, name, origin: "built-in", enabled: true, settings: {}, locked, ...(detail ? { detail } : {}) });
  return [
    ...CORE.map(([name, label, detail]) => make(`core:${name}`, "core", label, detail, true)),
    ...AGENTS.map(([name, label]) => make(`agent:${name}`, "agent", label, "reads the skills Packdeck switches")),
    { ...make(CREW_ID, "agent", CREW_LABEL, CREW_DETAIL), enabled: false },
    ...LINK_SOURCES.map(([name, label, detail]) => make(`link-source:${name}`, "link-source", label, detail)),
    ...WARNINGS.map(([name, label, locked]) => make(`warning:${name}`, "warning", label, locked ? "stays on with the typed yes it belongs to" : "shown on drafts", locked)),
    ...ROUTES.map(([name, label]) => make(`route:${name}`, "route", label, "Send a request through this AI")),
    ...listPrompts().map((prompt) => make(`prompt:${prompt.id}`, "prompt", prompt.title, prompt.purpose)),
    ...VIEWS.map(([name, label]) => make(`view:${name}`, "view", label, undefined, name === "plugins")),
  ];
}

export interface PluginFile {
  version: 1;
  plugins: Array<{ id: string; kind: PluginKind; origin: PluginOrigin; enabled: boolean; settings: Record<string, string>; locked: boolean; manifest?: Manifest; removed?: boolean }>;
  // Records this version does not know, kept as written.
  extra?: unknown[];
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

function isStringMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((item) => typeof item === "string");
}

export interface Loaded {
  plugins: Plugin[];
  extra: unknown[];
  text: string | null;
}

// A plugins.json that cannot be read stops the change commands with its reason, but every effect reads defaults
// through pluginEffects, so a damaged file never hides a view or turns a check off.
export function loadPlugins(home: string): Loaded {
  const text = readText(path.join(home, PLUGINS_FILE));
  const base = builtins();
  if (text === null) return { plugins: base, extra: [], text };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PackdeckError("plugins.json is not valid JSON; fix or remove it in the Packdeck folder");
  }
  const file = parsed as Partial<PluginFile> | null;
  if (!file || typeof file !== "object" || file.version !== 1 || !Array.isArray(file.plugins)) throw new PackdeckError("plugins.json is not a plugin list this version reads");
  const saved = new Map<string, Record<string, unknown>>();
  const extra: unknown[] = [];
  const known = new Set(base.map((plugin) => plugin.id));
  for (const record of file.plugins as unknown[]) {
    const item = record as Record<string, unknown> | null;
    if (item && typeof item === "object" && typeof item.id === "string" && known.has(item.id)) saved.set(item.id, item);
    else if (item?.kind === "agent" && item.origin === "manifest") {
      const agent = storedAgent(item);
      if (base.some((plugin) => plugin.id === agent.id)) throw new PackdeckError(`duplicate Agent ${agent.id}`, "CONFLICT");
      base.push(agent);
    } else extra.push(record);
  }
  if (Array.isArray(file.extra)) extra.push(...file.extra);
  const plugins = base.map((plugin) => {
    const item = saved.get(plugin.id);
    if (!item) return plugin;
    // Locked records and every record's identity come from the registry, never from the file.
    return {
      ...plugin,
      ...(plugin.kind === "agent" && plugin.id !== CREW_ID && item.removed === true ? { removed: true } : {}),
      enabled: plugin.kind === "agent" && plugin.id !== CREW_ID && item.removed === true ? false : plugin.locked ? true : typeof item.enabled === "boolean" ? item.enabled : plugin.enabled,
      settings: !plugin.locked && isStringMap(item.settings) ? item.settings : {},
    };
  });
  return { plugins, extra, text };
}

export function serializePlugins(plugins: Plugin[], extra: unknown[]): string {
  const file: PluginFile = {
    version: 1,
    plugins: plugins.map((plugin) => ({ id: plugin.id, kind: plugin.kind, origin: plugin.origin, enabled: plugin.enabled, settings: plugin.settings, locked: plugin.locked, manifest: plugin.manifest, removed: plugin.removed })),
    ...(extra.length ? { extra } : {}),
  };
  return JSON.stringify(file, null, 2) + "\n";
}

// What the rest of Packdeck reads: never throws.
export interface Effects {
  off: Set<string>;
  prompts: Record<string, { text: string; version: number }>;
}

export function pluginEffects(home: string): Effects {
  let loaded: Loaded;
  try {
    loaded = loadPlugins(home);
  } catch {
    return { off: new Set(), prompts: {} };
  }
  const off = new Set(loaded.plugins.filter((plugin) => !plugin.enabled && !plugin.locked).map((plugin) => plugin.id));
  const prompts: Effects["prompts"] = {};
  for (const plugin of loaded.plugins) {
    if (plugin.kind !== "prompt" || plugin.settings.text === undefined) continue;
    const version = Number(plugin.settings.version);
    if (Number.isSafeInteger(version)) prompts[plugin.id.slice("prompt:".length)] = { text: plugin.settings.text, version };
  }
  return { off, prompts };
}

export function isOff(home: string, id: string): boolean {
  return pluginEffects(home).off.has(id);
}

// ---- Change sets ----

export type Operation =
  | { op: "add"; id: string; draft?: string; manifest?: Manifest }
  | { op: "remove"; id: string }
  | { op: "switch"; id: string; enabled: boolean }
  | { op: "set"; id: string; key: string; value: string | null }
  | { op: "add-member"; profile: string; pack: string; skill?: string; relativePath?: string }
  | { op: "remove-member"; profile: string; pack: string; skill?: string };

export interface ChangeSet {
  title?: string;
  operations: Operation[];
}

const KEYS: Record<string, string[]> = {
  add: ["op", "id", "draft", "manifest"],
  remove: ["op", "id"],
  switch: ["op", "id", "enabled"],
  set: ["op", "id", "key", "value"],
  "add-member": ["op", "profile", "pack", "skill", "relativePath"],
  "remove-member": ["op", "profile", "pack", "skill"],
};

const ID = /^(agent|link-source|warning|route|prompt|view|pack|profile|core):(.+)$/;

export function parseChangeSet(value: unknown): ChangeSet {
  const bad = (reason: string): never => {
    throw new PackdeckError(`not a change set: ${reason}`, "INVALID_USAGE");
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad("it must be an object with an operations list");
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (key !== "operations" && key !== "title") bad(`unknown key ${key}`);
  if (record.title !== undefined && (typeof record.title !== "string" || record.title.length > 200)) bad("title must be text up to 200 characters");
  if (!Array.isArray(record.operations) || record.operations.length === 0) return bad("operations must list at least one operation");
  if (record.operations.length > MAX_OPERATIONS) return bad(`at most ${MAX_OPERATIONS} operations`);
  const operations = record.operations.map((raw, index): Operation => {
    const at = `operation ${index + 1}`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad(`${at} must be an object`);
    const item = raw as Record<string, unknown>;
    const allowed = typeof item.op === "string" ? Object.hasOwn(KEYS, item.op) ? KEYS[item.op] : undefined : undefined;
    if (!allowed) return bad(`${at} has no known op (${Object.keys(KEYS).join(", ")})`);
    for (const key of Object.keys(item)) if (!allowed.includes(key)) bad(`${at} has unknown key ${key}`);
    const text = (key: string, optional = false): string => {
      const field = item[key];
      if (field === undefined && optional) return undefined as unknown as string;
      if (typeof field !== "string" || field === "" || field.length > 20000) return bad(`${at} needs ${key} as text`);
      return field;
    };
    switch (item.op) {
      case "add":
        if (item.manifest !== undefined) {
          if (!text("id").startsWith("agent:") || item.draft !== undefined) return bad(`${at}: only an Agent takes a manifest, never a draft`);
          return { op: "add", id: text("id"), manifest: parseManifest(item.manifest) };
        }
        return { op: "add", id: text("id"), ...(item.draft === undefined ? {} : { draft: text("draft") }) };
      case "remove":
        return { op: "remove", id: text("id") };
      case "switch":
        if (typeof item.enabled !== "boolean") return bad(`${at} needs enabled as true or false`);
        return { op: "switch", id: text("id"), enabled: item.enabled };
      case "set": {
        if (item.value !== null && typeof item.value !== "string") return bad(`${at} needs value as text, or null to clear it`);
        return { op: "set", id: text("id"), key: text("key"), value: item.value as string | null };
      }
      case "add-member":
        return { op: "add-member", profile: text("profile"), pack: text("pack"), ...(item.skill === undefined ? {} : { skill: text("skill") }), ...(item.relativePath === undefined ? {} : { relativePath: text("relativePath") }) };
      default:
        return { op: "remove-member", profile: text("profile"), pack: text("pack"), ...(item.skill === undefined ? {} : { skill: text("skill") }) };
    }
  });
  return { ...(typeof record.title === "string" ? { title: record.title } : {}), operations };
}

// ---- Checking a set ----

// A staged import a set can save: what it would add, and a stamp that changes when its files or chosen skills do.
export interface DraftView {
  pack: PackRecord;
  stamp: string;
}

// What a change set can name besides the built-in parts.
export interface Library {
  homes: Homes;
  held: QuarantineEntry[];
  packs: PackRecord[];
  profiles: Profile[];
  // The skill names profiles keep from folders they hold whole.
  heldNames: HeldNames[];
  // Packs that have a skill in the quarantine folder.
  quarantined: Set<string>;
  // Packs the settings still switch skills of; removing one needs a Restore first.
  switched: Set<string>;
  // Packs the person gave a yes for hooks or tool servers, with the ids of those parts.
  approved: Map<string, string[]>;
  // The setting that has the person take such a yes back before the pack is removed.
  withdrawFirst: boolean;
  // Skills that are off, each as its pack id and name joined by a NUL.
  off: Set<string>;
  // False when the saved switches could not be read, so off holds only the skills moved to the quarantine folder.
  offKnown: boolean;
  // Read only. A string says why the draft cannot be saved.
  draft(id: string): DraftView | string;
  checkProfileSettings(homes: Homes, profiles: Profile[], packs: PackRecord[]): { files: Array<{ path: string; agentSettings?: "codex" | "antigravity" }>; grokCopies: string[] };
  profileOutcome(homes: Homes, profiles: Profile[], packs: PackRecord[]): ProfileOutcome;
  profileClashes(profiles: Profile[], packs: PackRecord[]): Clash[];
  checkQuarantine(packId: string, only?: string[]): { destination: string; stamp: string; nestedIn?: string[] }[];
  packStamp(packId: string, removed: boolean): string;
}

export interface AgentStep {
  record: Plugin;
  logo?: string;
  writeLogo?: boolean;
  roots?: string[];
  restores?: { pack: string; only: string[]; stamps: string[] }[];
  folders?: { kind: string; path: string }[];
  skills?: { name: string; folder: string }[];
  identities?: string[];
}

export interface Step {
  agent?: AgentStep;
  op: Operation;
  text: string;
}

export interface Checked {
  ok: boolean;
  steps: Step[];
  refusals: Array<{ n: number; text: string }>;
  // Plugins a removal would leave behind a dependent of, by what holds them.
  dependents: Array<{ id: string; heldBy: string[] }>;
  // What Undo will not give back.
  note?: string;
  clashes?: Clash[];
  // True when the set changes what an agent reads: it switches a profile or changes the members of one that is on.
  touchesSettings: boolean;
  destinations: Array<{ n: number; agents: string[]; files: string[] }>;
  // Names exactly what was checked, so Apply can refuse when that is no longer what would happen.
  digest: string;
}

export function packIdOf(id: string): string | null {
  return id.startsWith("pack:") && id.length > 5 ? id.slice(5) : null;
}

export function profileNameOf(id: string): string | null {
  return id.startsWith("profile:") && id.length > 8 ? id.slice(8) : null;
}

export function packOrigin(pack: PackRecord): PluginOrigin {
  if (pack.origin === "installed") return "installed";
  if (pack.builtWithAi) return "ai";
  if (pack.id.startsWith("builtin:")) return "built-in";
  const source = pack.source.trim();
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^[^/\\\s:]+\/[^/\\\s:]+$/.test(source) ? "link" : "folder";
}

// Packs and profiles as plugin records, read from the library.
export function libraryPlugins(library: Library): Plugin[] {
  return [
    ...library.packs.map((pack): Plugin => {
      const total = pack.skills.length;
      const off = pack.skills.filter(({ name }) => library.off.has(`${pack.id}\0${name}`)).length;
      const count = `${total} skill ${total === 1 ? "file" : "files"}`;
      const detail = pack.origin === "installed" ? count : library.offKnown ? `${count} · ${off} switched off in the library` : `${count} · switched-off skills not known`;
      return { id: `pack:${pack.id}`, kind: "pack", name: pack.id, origin: packOrigin(pack), enabled: !pack.libraryOnly && off < total, settings: {}, locked: false, detail };
    }),
    ...library.profiles.map((profile): Plugin => ({ id: `profile:${profile.name}`, kind: "profile", name: profile.name, origin: "built-in", enabled: profile.on, settings: {}, locked: false, detail: `${profile.members.length} member${profile.members.length === 1 ? "" : "s"}` })),
  ];
}

interface Virtual {
  plugins: Map<string, Plugin>;
  packs: Map<string, PackRecord>;
  profiles: Map<string, Profile>;
}

function virtualWorld(loaded: Plugin[], library: Library): Virtual {
  return {
    plugins: new Map(loaded.map((plugin) => [plugin.id, structuredClone(plugin)])),
    packs: new Map(library.packs.map((pack) => [pack.id, pack])),
    profiles: new Map(library.profiles.map((profile) => [profile.name, structuredClone(profile)])),
  };
}

// The refusal the profile commands themselves would give, or null.
function profileTrouble(check: () => void): string | null {
  try {
    check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const nextVersion = (settings: Record<string, string>, prompt: string): number => {
  const previous = Number(settings.version);
  return (Number.isSafeInteger(previous) ? previous : getPrompt(prompt).version) + 1;
};

// Reads every operation against a copy of the list, in order, so a name an earlier operation added is known to a later
// one. Every refusal is collected: one refusal refuses the set, and the person sees them all at once.
export function checkChangeSet(set: ChangeSet, loaded: Plugin[], library: Library, shown?: ShownChecks): Checked {
  const slots = { deferred: false };
  const { bound, ...checked } = inspectChangeSet(set, loaded, library, new Map(), slots);
  shown?.keep(checked.digest, bound);
  if (checked.ok && slots.deferred) {
    checked.note = [checked.note, "Two folder names differ only by case. Before saving, Apply will check that the library can keep them separate."].filter(Boolean).join(" ");
  }
  return checked;
}

function checkInventorySlot(base: Homes, root: string): void {
  checkPackSlot(base.packdeck, `installed:${root}`, true, base.skillRoots.find((item) => item.id === root)?.path);
}

function skillPreview(skills: SkillRecord[]) {
  return skills.map(({ name, directory }) => ({ name, folder: directory }));
}

function overlapsRestored(occupied: ReadonlySet<string>, destination: string, nestedIn?: readonly string[]): boolean {
  const place = normalizePath(destination);
  const allowed = new Set((nestedIn ?? []).map(normalizePath));
  return [...occupied].some((other) => other === place || other.startsWith(place + path.sep) || (place.startsWith(other + path.sep) && !allowed.has(other)));
}

function inspectChangeSet(
  set: ChangeSet,
  loaded: Plugin[],
  library: Library,
  restores: Map<Operation, string[]>,
  slots: SlotCheck,
  readers = new Map<Operation, Homes>(),
  settingsHomes = new Map<Operation, Homes>(),
  checkedTargets?: { files: Map<string, "codex" | "antigravity" | undefined>; grokCopies: Set<string> },
  sameSkills = new Map<AgentStep, (now: SkillRecord[]) => boolean>(),
  prior?: { packs?: Record<string, string>; members?: Record<string, string[][]>; removals?: Record<string, { paths: string[]; stamp: string }[]> },
): Checked & { bound: Bound } {
  const world = virtualWorld(loaded, library);
  // A hold this set ends takes its kept names with it, as saving the profiles will.
  let heldNames = library.heldNames;
  // Removal must not free an ID for a different Restore destination within this set.
  const agentIds = new Set(loaded.filter((plugin) => plugin.kind === "agent").map((plugin) => plugin.id));
  // Only this pass can reuse resolutions. The locked review and the final scan each start afresh.
  const resolved = new Map<Manifest, ReturnType<typeof resolveManifest>>();
  let current: ReturnType<typeof agentRegistry> | undefined;
  const registry = () => current ??= agentRegistry(library.homes, [...world.plugins.values()], false, resolved);
  const destinations: { n: number; agents: string[]; files: string[]; grokCopies: string[] }[] = [];
  const steps: Step[] = [];
  const refusals: Checked["refusals"] = [];
  const dependents: Checked["dependents"] = [];
  const drafts = new Map<string, string>();
  const restoredPaths = new Set<string>();
  const quarantined = new Set(library.quarantined);
  const returned = new Set<string>();
  const added: { n: number; step: Step; agent: AgentStep; roots: SkillRoot[] }[] = [];
  const affectedProfiles = new Set<string>();
  const affectedPacks = new Set<string>();
  const withdrawals: Array<{ pack: string; parts: string[] }> = [];
  const turnedOn = new Set<string>();
  let touchesSettings = false;
  // What the last settings write makes every plugin from. A later step that changes a profile that is off, or removes a pack
  // or an agent, writes none, so its change is not in them.
  let written: { homes: Homes; profiles: Profile[]; packs: PackRecord[] } | undefined;
  const refuse = (n: number, text: string) => refusals.push({ n, text });
  const own = <T,>(record: Record<string, T> | undefined, key: string): T | undefined =>
    record && Object.hasOwn(record, key) ? record[key] : undefined;
  const checkedMembers: Record<string, string[][]> = {};
  const checkedRemovals: Record<string, { paths: string[]; stamp: string }[]> = {};
  const memberKey = (op: Extract<Operation, { op: "add-member" | "remove-member" }>) => JSON.stringify([op.pack, op.skill ?? null, op.op === "add-member" ? (op.relativePath ?? null) : null]);
  const skillPaths = (skill: SkillRecord): string[] => [skill.directory, ...linkedTargets(skill.directory, skillTextFile(skill), skill.symlinkTarget)];
  // When every checked entry lies in a closed folder, closing alone explains the refusal; when an open entry is also
  // gone, keep the closed folder and let the caller scope the open loss (a retired pack vs. one open copy of a skill).
  const closedReasonFor = (
    matched: string[][] | undefined,
    fallback: string | ((openPaths: string[]) => string),
  ): string | undefined => {
    if (!matched?.length) return undefined;
    const unique = new Map<string, ClosedFolder>();
    const openPaths: string[] = [];
    for (const paths of matched) {
      const folder = paths.map(leftOutAt).find(Boolean);
      if (folder) unique.set(folder.path, folder);
      else openPaths.push(paths[0]);
    }
    if (!unique.size) return undefined;
    const closedText = [...unique.values()].map(couldNotOpen).join("; ");
    if (!openPaths.length) return closedText;
    return `${closedText}; ${typeof fallback === "function" ? fallback(openPaths) : fallback}`;
  };
  const closedInstalledPack = (pack: string): ClosedFolder | undefined => {
    if (!pack.startsWith("installed:")) return undefined;
    const rootId = pack.slice("installed:".length);
    const reg = registry();
    const active = reg.all.find((item) => item.id === rootId);
    if (active) return leftOutAt(active.path);
    for (const [agentId, roots] of reg.unavailable) {
      const index = roots.indexOf(rootId);
      if (index < 0) continue;
      const manifest = world.plugins.get(agentId)?.manifest;
      const skill = manifest?.skills[index];
      const folder = skill ? manifestParents({ ...manifest, skills: [skill], hooks: [], agents: [] }, library.homes).map(leftOutAt).find(Boolean) : undefined;
      if (folder) return folder;
    }
    const checkedSource = own(prior?.packs, pack);
    return checkedSource ? leftOutAt(checkedSource) : undefined;
  };
  const settings = (n: number, op: Operation) => {
    touchesSettings = true;
    try {
      const { homes, specs } = registry();
      const present = withPresentAgents(homes);
      const agents = specs.filter((spec) => spec.settings && !present.inactiveAgents?.includes(spec.id)).map((spec) => spec.id);
      const { files, grokCopies } = library.checkProfileSettings(present, [...world.profiles.values()], [...world.packs.values()]);
      destinations.push({ n, agents, files: files.map(({ path: file }) => file), grokCopies });
      settingsHomes.set(op, present);
      written = { homes: present, profiles: structuredClone([...world.profiles.values()]), packs: [...world.packs.values()] };
      for (const { path: file, agentSettings } of files) {
        if (checkedTargets && (!checkedTargets.files.has(file) || agentSettings)) checkedTargets.files.set(file, agentSettings);
      }
      for (const dest of grokCopies) checkedTargets?.grokCopies.add(dest);
    }
    catch (error) { refuse(n, error instanceof Error ? error.message : String(error)); }
  };
  set.operations.forEach((op, index) => {
    const n = index + 1;
    const step = (text: string) => steps.push({ op, text });
    if (op.op === "add-member" || op.op === "remove-member") {
      const name = profileNameOf(op.profile);
      const profile = name === null ? undefined : world.profiles.get(name);
      if (!profile) return refuse(n, `no profile ${op.profile}; add it earlier in this set`);
      const pack = packIdOf(op.pack);
      const what = `${op.pack}${op.skill ? `/${op.skill}` : ""}`;
      if (pack === null || !world.packs.has(pack)) {
        const folder = pack ? closedInstalledPack(pack) : undefined;
        if (folder) return refuse(n, op.op === "add-member" ? `${op.profile} cannot take ${what}: ${couldNotOpen(folder)}` : couldNotOpen(folder));
        const fallback = `no pack ${op.pack}; add it earlier in this set`;
        const reason = closedReasonFor(own(prior?.members, memberKey(op)), fallback);
        if (reason) return refuse(n, op.op === "add-member" ? `${op.profile} cannot take ${what}: ${reason}` : reason);
        return refuse(n, fallback);
      }
      affectedProfiles.add(profile.name);
      affectedPacks.add(pack);
      const packRecord = world.packs.get(pack)!;
      if (op.op === "add-member") {
        if (profile.members.some((member) => isSkillMember(member) && member.packId === pack && (member.skillName === undefined || member.skillName === op.skill))) return refuse(n, `${op.profile} already holds ${what}`);
        const member: ProfileMember = { packId: pack, ...(op.skill === undefined ? {} : { skillName: op.skill, ...(op.relativePath === undefined ? {} : { relativePath: op.relativePath }) }) };
        const trouble = profileTrouble(() => assertCanAdd(profile, [member], [...world.packs.values()], heldNames, registry().homes));
        if (trouble) {
          const skillName = op.skill;
          const missing = skillName !== undefined && !packRecord.skills.some((skill) => skill.name === skillName && (!op.relativePath || skill.relativePath === op.relativePath));
          const reason = missing
            ? closedReasonFor(own(prior?.members, memberKey(op)), (openPaths) => `Packdeck no longer finds ${skillName} at ${openPaths.join(", ")}`)
            : undefined;
          return refuse(n, `${op.profile} cannot take ${what}: ${reason ?? trouble}`);
        }
        if (packRecord.origin === "installed") {
          const matched = op.skill === undefined ? packRecord.skills : packRecord.skills.filter((skill) => skill.name === op.skill && (!op.relativePath || skill.relativePath === op.relativePath));
          if (matched.length) checkedMembers[memberKey(op)] = matched.map(skillPaths);
        }
        profile.members.push(member);
        if (profile.on) settings(n, op);
        return step(`Add ${what} to ${op.profile}`);
      }
      const at = profile.members.findIndex((member) => isSkillMember(member) && member.packId === pack && member.skillName === op.skill);
      if (at < 0) return refuse(n, `${op.profile} does not hold ${what}`);
      if (packRecord.origin === "installed") {
        const matched = op.skill === undefined ? packRecord.skills : packRecord.skills.filter((skill) => skill.name === op.skill);
        if (matched.length) checkedMembers[memberKey(op)] = matched.map(skillPaths);
      }
      profile.members.splice(at, 1);
      if (op.skill === undefined) heldNames = heldNames.filter((entry) => entry.profile !== profile.name || entry.packId !== pack);
      if (profile.on) settings(n, op);
      return step(`Remove ${what} from ${op.profile}`);
    }
    const id = op.id;
    if (!ID.test(id)) return refuse(n, `${JSON.stringify(id)} is not an id like kind:name`);
    const kind = ID.exec(id)![1] as PluginKind;
    const known = world.plugins.get(id);
    if (id === CREW_ID) {
      if (op.op === "switch") {
        known!.enabled = op.enabled;
        return step(`Switch ${CREW_LABEL} badges ${op.enabled ? "on" : "off"}`);
      }
      if (op.op === "set" && op.key === "source" && (op.value === "your-word" || op.value === "ask-infinitary")) {
        known!.settings = { source: op.value };
        return step(`Set ${CREW_LABEL} source to ${op.value === "your-word" ? "Packdeck switch" : "Ask Infinitary"}`);
      }
      return refuse(n, `${CREW_LABEL} has only a badge switch and a source setting`);
    }
    if (kind === "agent") {
      try {
        const before = registry();
        if (op.op === "add") {
          if (agentIds.has(id) || !op.manifest || id !== `agent:${op.manifest.id}`) throw new PackdeckError(`${id} needs a new, matching Agent manifest`, "INVALID_USAGE");
          const registration = resolveManifest(op.manifest, library.homes, before.all);
          const { spec, roots, stamps } = registration;
          for (const root of roots) {
            const pack = `installed:${root.id}`;
            checkInventorySlot(library.homes, root.id);
            if (steps.some(({ op }) => op.op === "add" && op.draft && samePackSlot(library.homes.packdeck, op.id.slice(5), pack, slots))) {
              throw new PackdeckError(`${pack} conflicts with a library pack`, "CONFLICT");
            }
          }
          const record = manifestPlugin(op.manifest);
          resolved.set(record.manifest!, registration);
          agentIds.add(id);
          world.plugins.set(id, record);
          current = undefined;
          readers.set(op, registry().homes);
          const logo = checkedLogo(op.manifest.logo);
          const folders = [
            ...roots.map((root) => ({ kind: "Skills", path: root.path })),
            ...(spec.hooks ?? []).map((path) => ({ kind: "Hooks", path })),
            ...(spec.agents ?? []).map((path) => ({ kind: "Agents", path })),
          ];
          const agent: AgentStep = { record: structuredClone(record), logo, writeLogo: !!logo, roots: spec.reads, folders, identities: stamps };
          const step: Step = { op, text: `Add ${record.name}`, agent };
          steps.push(step);
          added.push({ n, step, agent, roots });
          return;
        }
        if (!known || known.removed) throw new PackdeckError(`no plugin ${id}`, "NOT_FOUND");
        const key = id.slice(6);
        if (op.op === "set") {
          if (op.key !== "logo") throw new PackdeckError(`${id} has no setting ${op.key}`, "INVALID_USAGE");
          const logo = checkedLogo(op.value);
          known.settings = { ...known.settings, logo: logo ? logoHash(logo) : "letter" };
          steps.push({ op, text: `Change ${known.name} logo${logo ? "" : " to a letter tile"}`, agent: { record: structuredClone(known), logo, writeLogo: true } });
          return;
        }
        const spec = before.specs.find((item) => item.id === key);
        const roots = spec?.reads ?? before.unavailable.get(id) ?? [];
        for (const root of roots) checkInventorySlot(library.homes, root);
        const remove = op.op === "remove";
        const held = library.held.filter((entry) => {
          if (returned.has(entry.id) || !quarantined.has(entry.packId)) return false;
          if (entry.harness) return entry.harness === key;
          // Old entries have no owner. Only a unique built-in folder switch could have moved one.
          const possible = HARNESSES.filter((item) => item.reads.includes(entry.rootId) && !item.configRoots.includes(entry.rootId));
          return possible.length === 1 && possible[0].id === key;
        });
        if (!spec && (!remove || held.length)) {
          const closed = known.manifest ? manifestParents(known.manifest, library.homes).map(leftOutAt).find(Boolean) : undefined;
          if (closed) throw new PackdeckError(`${known.name}: ${couldNotOpen(closed)}`, closedFolderCliCode(closed));
          throw new PackdeckError(`${known.name}: repair its folders before continuing`, "REFUSED");
        }
        const restores: NonNullable<AgentStep["restores"]> = [];
        const destinations: string[] = [];
        if (remove) {
          for (const pack of new Set(held.map((entry) => entry.packId))) {
            const only = held.filter((entry) => entry.packId === pack).map((entry) => entry.id);
            const entries = library.checkQuarantine(pack, only);
            for (const { destination, nestedIn } of entries) {
              if (overlapsRestored(restoredPaths, destination, nestedIn)) throw new PackdeckError(`overlapping restores at ${destination}`, "REFUSED");
              restoredPaths.add(normalizePath(destination));
              destinations.push(destination);
            }
            restores.push({ pack, only, stamps: entries.map(({ stamp }) => stamp) });
            for (const id of only) returned.add(id);
            if (library.held.every((entry) => entry.packId !== pack || returned.has(entry.id))) quarantined.delete(pack);
          }
          if (known.manifest) world.plugins.delete(id);
          else known.removed = true;
        }
        known.enabled = op.op === "switch" && op.enabled;
        current = undefined;
        const after = registry();
        readers.set(op, after.homes);
        for (const root of roots) {
          const pack = `installed:${root}`;
          if (after.homes.skillRoots.some((item) => item.id === root)) continue;
          const holders = [...world.profiles.values()].filter((profile) => profile.members.some((member) => member.packId === pack));
          if (holders.length) {
            const heldBy = holders.map((profile) => `profile:${profile.name}`);
            dependents.push({ id, heldBy });
            throw new PackdeckError(`${pack} is held by ${heldBy.join(", ")}; remove it from those profiles first`, "REFUSED");
          }
          world.packs.delete(pack);
        }
        const action = remove ? `Remove ${known.name}; keep its files` : `Switch ${id} ${known.enabled ? "on" : "off"}`;
        steps.push({ op, text: destinations.length ? `Restore ${destinations.join(", ")}, then ${action}` : action,
          agent: { record: structuredClone(known), roots, restores, writeLogo: remove && !!known.settings.logo } });
        return;
      } catch (error) { return refuse(n, error instanceof Error ? error.message : String(error)); }
    }
    if (op.op === "add") {
      if (kind === "profile") {
        const name = profileNameOf(id);
        if (name === null || name.length > 100 || /[\u0000-\u001f]/.test(name)) return refuse(n, `${id} is not a profile name`);
        if (world.profiles.has(name)) return refuse(n, `${id} already exists`);
        const taken = [...world.profiles.keys()].find((other) => pluginSlug(other) === pluginSlug(name));
        if (taken) return refuse(n, `${name} uses the same plugin name as ${taken}`);
        if (op.draft !== undefined) return refuse(n, "only a pack takes a draft");
        world.profiles.set(name, { name, on: false, members: [] });
        return step(`Add profile ${name}`);
      }
      if (kind !== "pack") return refuse(n, `${id}: built-in parts are switched on or off; only a pack or a profile is added`);
      const pack = packIdOf(id);
      if (pack === null) return refuse(n, `${id} is not a pack id`);
      if (world.packs.has(pack)) return refuse(n, `${id} is already in the library`);
      try {
        // Even a removed reader still needs its slot for retirement at the end of this set.
        checkImportSlot(library.homes.packdeck, pack, () => [...registry().reserved, ...steps.flatMap((step) => step.agent?.roots ?? [])], slots);
      } catch (error) { return refuse(n, error instanceof Error ? error.message : String(error)); }
      if (op.draft === undefined) return refuse(n, `${id}: a pack comes through a staged import draft; add it with the draft's id`);
      if (drafts.has(op.draft)) return refuse(n, `draft ${op.draft} was already saved earlier in this set`);
      const draft = library.draft(op.draft);
      if (typeof draft === "string") return refuse(n, `draft ${op.draft} is not ready to save: ${draft}`);
      if (draft.pack.id !== pack) return refuse(n, `draft ${op.draft} holds ${draft.pack.id}, not ${pack}`);
      world.packs.set(pack, draft.pack);
      drafts.set(op.draft, draft.stamp);
      return step(`Add pack ${pack} from draft ${op.draft}`);
    }
    if (op.op === "remove") {
      if (kind === "profile") {
        const name = profileNameOf(id)!;
        const profile = world.profiles.get(name);
        if (!profile) return refuse(n, `no profile ${id}`);
        if (profile.on) return refuse(n, `${id} is on; switch it off first in this set`);
        world.profiles.delete(name);
        heldNames = heldNames.filter((entry) => entry.profile !== name);
        return step(`Remove profile ${name}`);
      }
      if (kind !== "pack") return refuse(n, `${id}: ${known?.locked ? "locked" : "a built-in part is switched off, not removed"}`);
      const pack = packIdOf(id)!;
      if (!world.packs.has(pack)) {
        const folder = closedInstalledPack(pack);
        if (folder) return refuse(n, couldNotOpen(folder));
        const fallback = `no pack ${id}`;
        const reason = pack.startsWith("installed:") ? closedReasonFor(own(prior?.removals, pack)?.map((entry) => entry.paths), fallback) : undefined;
        return refuse(n, reason ?? fallback);
      }
      const packRecord = world.packs.get(pack)!;
      if (packRecord.origin === "installed") {
        checkedRemovals[pack] = packRecord.skills.map((skill) => ({ paths: skillPaths(skill), stamp: JSON.stringify(skill) }));
      }
      if (library.switched.has(pack)) return refuse(n, `${id} still has switches in agent settings; use Restore settings first`);
      const holders = [...world.profiles.values()].filter((profile) => profile.members.some((member) => member.packId === pack)).map((profile) => `profile:${profile.name}`);
      if (holders.length) {
        dependents.push({ id, heldBy: holders });
        return refuse(n, `${id} is held by ${holders.join(", ")}; remove it from them earlier in this set`);
      }
      const yes = library.approved.get(pack);
      if (yes && library.withdrawFirst) return refuse(n, `${id} has a yes for hooks or tool servers; take it back first (${yes.map((part) => `packdeck parts deny ${part}`).join(", ")}), or switch off "Take back a yes before removing a pack" in Settings`);
      let putBack = "";
      if (quarantined.has(pack)) {
        try {
          const entries = library.checkQuarantine(pack);
          const occupied = new Set(restoredPaths);
          for (const { destination, nestedIn } of entries) {
            if (overlapsRestored(occupied, destination, nestedIn)) {
              throw new PackdeckError(`quarantined skills would restore to overlapping locations at ${destination}`, "REFUSED");
            }
            occupied.add(normalizePath(destination));
          }
          for (const place of occupied) restoredPaths.add(place);
          restores.set(op, entries.map(({ stamp }) => stamp));
          putBack = ` (restore quarantined skills first: ${entries.map(({ destination }) => destination).join(", ")})`;
        } catch (error) {
          return refuse(n, error instanceof Error ? error.message : String(error));
        }
        quarantined.delete(pack);
        for (const entry of library.held) if (entry.packId === pack) returned.add(entry.id);
      }
      affectedPacks.add(pack);
      world.packs.delete(pack);
      if (yes) withdrawals.push({ pack: id, parts: yes });
      return step(`Remove pack ${pack}${putBack}`);
    }
    if (op.op === "switch") {
      if (kind === "profile") {
        const name = profileNameOf(id)!;
        const profile = world.profiles.get(name);
        if (!profile) return refuse(n, `no profile ${id}`);
        affectedProfiles.add(name);
        if (profile.on !== op.enabled) {
          const packs = [...world.packs.values()];
          const trouble = op.enabled ? profileTrouble(() => profileSkills(withoutGoneSkills(profile, packs), packs)) : null;
          if (trouble) return refuse(n, `${id} cannot be switched on: ${trouble}`);
          profile.on = op.enabled;
          settings(n, op);
          if (op.enabled) turnedOn.add(name);
        }
        return step(`Switch ${id} ${op.enabled ? "on" : "off"}`);
      }
      if (kind === "pack") return refuse(n, `${id}: a pack is switched through a profile that holds it`);
      if (!known) return refuse(n, `no plugin ${id}`);
      if (known.locked) return refuse(n, `${id} is locked and is never changed by a set`);
      if (kind === "prompt") return refuse(n, `${id}: a prompt is edited, not switched; set its text, or clear it with null`);
      known.enabled = op.enabled;
      return step(`Switch ${id} ${op.enabled ? "on" : "off"}`);
    }
    // set
    if (!known) return refuse(n, `no plugin ${id}`);
    if (known.locked) return refuse(n, `${id} is locked and is never changed by a set`);
    if (kind !== "prompt" || op.key !== "text") return refuse(n, `${id} has no setting ${op.key}${kind === "prompt" ? "; a prompt's setting is text" : ""}`);
    if (op.value === null) {
      known.settings = {};
      return step(`Go back to the built-in text of ${id}`);
    }
    const trouble = promptCopyTrouble(id.slice("prompt:".length), op.value);
    if (trouble) return refuse(n, `${id}: ${trouble}`);
    known.settings = { text: op.value, version: String(nextVersion(known.settings, id.slice("prompt:".length))) };
    return step(`Keep your copy of ${id} as version ${known.settings.version}`);
  });
  // An added Agent's skills are listed as the whole set leaves them: any step, before or after it, can put a moved one back.
  const back = library.held.filter((entry) => returned.has(entry.id));
  const away = library.held.filter((entry) => !returned.has(entry.id));
  for (const { n, step, agent, roots } of added) {
    try {
      const skills = roots.flatMap((root) => rootSkills(root, away, { knownName: recordedName(library.homes.packdeck, root) }, back));
      agent.skills = skillPreview(skills);
      // Putting a skill back can change which name of a linked folder a scan meets first, so then the listed name of the
      // folder may differ. What each skill is called and the folder it is really in may not.
      const read = (list: SkillRecord[]) => JSON.stringify(list.map((skill) => [skill.name, skillRealFolder(skill), ...(back.length ? [] : [skill.directory])]).sort());
      const reviewed = read(skills);
      sameSkills.set(agent, (now) => read(now) === reviewed);
      step.text += ` · ${skills.length} skill${skills.length === 1 ? "" : "s"}${agent.logo ? "" : " · letter tile"}`;
    } catch (error) { refuse(n, error instanceof Error ? error.message : String(error)); }
  }
  const packsWithApprovals = withdrawals.map(({ pack }) => pack).join(", ");
  const restoredPacks = withdrawals.length === 1 ? "the pack" : "the packs";
  const undoNote = touchesSettings ? `Undo restores ${restoredPacks} and the profile changes, not the approval. It rebuilds affected generated plugins if needed.`
    : `Undo restores ${restoredPacks}, not the approval.`;
  const note = withdrawals.length ? `Removing ${packsWithApprovals} withdraws hook or tool-server approval. ${undoNote}` : undefined;
  // A settings write rebuilds every profile plugin, including ones currently off. A new pack's bytes are bound by
  // the draft stamp instead of the library stamp.
  const profiles = library.profiles.filter((profile) => touchesSettings || affectedProfiles.has(profile.name));
  for (const profile of profiles) for (const { packId } of profile.members) affectedPacks.add(packId);
  const packs = [...affectedPacks].sort().filter((id) => library.packs.some((pack) => pack.id === id))
    .map((id) => ({ id, stamp: library.packStamp(id, set.operations.some((op) => op.op === "remove" && op.id === `pack:${id}`)), yeses: library.approved.get(id) ?? [] }));
  // Only kept names this set itself frees, among the profiles bound above: a switch writes no kept names.
  const kept = library.heldNames.filter((entry) => !heldNames.includes(entry) && profiles.some((profile) => profile.name === entry.profile));
  const outcome = refusals.length || !written ? undefined : library.profileOutcome(written.homes, written.profiles, written.packs);
  // Later steps can add a skill or turn another holder off. Only the final membership and switches count.
  const enabled = [...turnedOn].filter((name) => world.profiles.get(name)?.on).map((name) => ({ name, enabled: true }));
  let clashes: Clash[] | undefined;
  if (enabled.length && !refusals.length) {
    const finalProfiles = [...world.profiles.values()];
    const active = library.profileClashes(finalProfiles, [...world.packs.values()]);
    clashes = switchClashes(finalProfiles, enabled, active, []);
  }
  const writtenHomes = written?.homes;
  const shownHomes = writtenHomes
    ? Object.fromEntries(HARNESSES.flatMap((spec) => (spec.settings && writtenHomes[spec.settings.home] ? [[spec.id, writtenHomes[spec.settings.home]!]] : [])))
    : undefined;
  const checkedPacks = Object.fromEntries(library.packs.filter((pack) => pack.origin === "installed").map((pack) => [pack.id, pack.source]));
  const bound: Bound = {
    operations: set.operations, title: set.title ?? "", steps: steps.map((step) => step.text), touchesSettings, destinations, agents: steps.flatMap((step) => step.agent ? [step.agent] : []),
    withdrawals, drafts: [...drafts].map(([id, stamp]) => ({ id, stamp })), restores: [...restores.values()], profiles, packs, kept, outcome, clashes: clashes ?? [],
    ...(shownHomes ? { shownHomes } : {}), shownPacks: checkedPacks,
    ...(Object.keys(checkedMembers).length ? { shownMembers: checkedMembers } : {}),
    ...(Object.keys(checkedRemovals).length ? { shownRemovals: checkedRemovals } : {}),
  };
  return { ok: refusals.length === 0, steps, refusals, dependents, touchesSettings, destinations, ...(clashes ? { clashes } : {}), digest: boundDigest(bound), bound, ...(note ? { note } : {}) };
}

// Which placeholders sit inside a data block and which outside, or null when the block marks do not pair up.
function framing(text: string): string | null {
  const found: string[] = [];
  let inside = false;
  for (const line of text.split(/\r?\n/)) {
    if (line === "BEGIN DATA" || line === "END DATA") {
      if (inside === (line === "BEGIN DATA")) return null;
      inside = !inside;
    } else for (const match of line.matchAll(/\{\{(\w+)\}\}/g)) found.push(`${match[1]}:${inside}`);
  }
  return inside ? null : found.sort().join(",");
}

// A copy must still ask for the same data, keep it framed as data and carry no credential, or a Send built from it
// would ask something the checks never see.
export function promptCopyTrouble(id: string, text: string): string | null {
  const built = getPrompt(id);
  const wanted = promptPlaceholders(built.text);
  if (wanted.join(",") !== promptPlaceholders(text).join(",")) return `keep exactly these {{placeholders}}: ${wanted.join(", ") || "none"}`;
  if (framing(text) !== framing(built.text)) return "keep each {{placeholder}} inside or outside BEGIN DATA and END DATA lines as the built-in text has it";
  if (built.text.includes(UNTRUSTED_SENTENCE) && !text.includes(UNTRUSTED_SENTENCE)) return "keep the sentence that tells the AI to treat the data as data";
  if (credentialIn(text)) return "it holds what looks like a password, key or token";
  return null;
}

// ---- Applying a set ----

// What the engine does for a set. Every method runs inside the write lock the caller holds.
export interface Host {
  // Every file and folder these operations can change, besides the plugin list itself.
  targets(operations: Operation[], touchesSettings: boolean, checkedTargets: { files: Map<string, "codex" | "antigravity" | undefined>; grokCopies: Set<string> }): Target[];
  profiles(): Profile[];
  useAgents(homes: Homes): void;
  createProfile(name: string): void;
  removeProfile(name: string): void;
  addMember(profile: string, member: { packId: string; skillName?: string; relativePath?: string }, checkedHomes?: Homes): ApplyReport | null;
  removeMember(profile: string, packId: string, skillName?: string, checkedHomes?: Homes): ApplyReport | null;
  switchProfile(name: string, on: boolean, checkedHomes?: Homes): ApplyReport;
  restoreQuarantined(packId: string, reviewed: string[], only?: string[]): void;
  removePack(packId: string): string[];
  confirmDraft(draftId: string): string[];
  refreshUndoPlugins(output: string, grokHooks: Map<string, Buffer | null>): string[];
  // Writes Grok Build's copy of a generated plugin at a new folder and returns the hash its custody must have. The plugin
  // keeps its own name, which finds its profile.
  grokCopies(): (source: string, to: string) => string;
  // A published Grok Build folder as it stands now, with the key its ownership record uses.
  grokCustody(dest: string): { key: string; custody: { identity: string; hash: string } | null; recorded: { identity: string; hash: string } | null };
  grokRecord(dest: string): { key: string; recorded: boolean };
  // The closed folder keeping Undo from checking or updating a Grok Build plugin folder, if any.
  grokUndoUnopened(dest: string, afterAbsent: boolean): { key: string; closed: ClosedFolder } | undefined;
  grokClosedRecorded(): Array<{ dest: string; key: string; closed: ClosedFolder }>;
  isGrokSettings(file: string): boolean;
  undoOwnership(reverting: ReadonlySet<string>, heldGrok?: ReadonlySet<string>): ReturnType<typeof undoNativeOwnership>;
  safeUndoAgentSettings(agent: NonNullable<Target["agentSettings"]>, file: string, text: string): { text: string; held: string[]; journal?: StateFile["files"][string]; denied?: string[] };
  safeUndoGrokSettings(file: string, text: string, heldGrokPaths: ReadonlySet<string>): { text: string; held: boolean; journal?: StateFile["files"][string] };
  confirmUndoAntigravitySettings(file: string, text: string): void;
  // Why taking some packs away, bringing others back and putting this older profiles.json in place would break something
  // made since the set, or null.
  undoTrouble(removed: string[], restored: ReadonlyMap<string, string>, profiles: string | null | undefined, existingQuarantine: Set<string>, existingSwitches: Set<string>): string | null;
  // What a person should do or know after agent settings went back.
  notices(files: string[], coveredClosed?: ReadonlySet<string>): string[];
}

export interface HistoryEntry {
  id: string;
  at: string;
  title?: string;
  summary: string[];
  targets: Saved[];
  marketplaceReaders?: string[];
  grokHeldAbsent?: string[];
  note?: string;
  touchesSettings: boolean;
}

interface HistoryFile {
  version: 1;
  keep: number;
  sets: HistoryEntry[];
}

const historyDir = (home: string) => path.join(home, "plugin-history");
const saves = (home: string, id: string) => path.join(historyDir(home), id);

export function readHistory(home: string): HistoryFile {
  const text = readText(path.join(home, HISTORY_FILE));
  if (text === null) return { version: 1, keep: HISTORY_KEEP, sets: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new PackdeckError("plugin-history.json is not valid JSON; fix or remove it in the Packdeck folder");
  }
  const file = parsed as Partial<HistoryFile> | null;
  if (!file || file.version !== 1 || !Array.isArray(file.sets) || !file.sets.every((entry) => Array.isArray(entry?.targets)) || !Number.isSafeInteger(file.keep) || (file.keep as number) < 1) throw new PackdeckError("plugin-history.json is not a history this version reads");
  return file as HistoryFile;
}

function assertPlainHistoryFile(file: string): void {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new PackdeckError(`${file} is not a plain file`, "REFUSED");
}

// Called under the write lock before an Apply; what it returns says, once that Apply has stopped, whether nothing of its set
// is left. The error cannot say so: its words are written where Apply stops, before putting back has worked. History is
// compared as well as the pending record because a commit can take effect and still report a failure. What cannot be read
// is not known to be nothing.
export function nothingLeftSince(configuredHome: string): () => boolean {
  const home = lockedWriteHome() ?? resolvedPlace(configuredHome) ?? configuredHome;
  const history = path.join(home, HISTORY_FILE);
  const before = readText(history);
  const waiting = waitingRecord(home);
  return () => {
    try { return !pluginRecoveryPending(home) && waitingRecord(home) === waiting && readText(history) === before; }
    catch { return false; }
  };
}

const awaitingCleanup = (home: string) => foldersAwaitingCleanup(home).map((folder) => `Packdeck could not open ${folder} to remove its recovery copies there; the next change after it opens removes them.`);

function newId(): string {
  return `set-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface Applied {
  id: string;
  steps: string[];
  note?: string;
  effects: string[];
  commands: ApplyReport["commands"];
}

// Check again under the caller's write lock: the library can change after the person sees the preview.
export function applyChangeSet(configuredHome: string, host: Host, set: ChangeSet, library: Library, expected?: string, shown?: ShownChecks, now = new Date(), destination = publicationHome(configuredHome, lockedWriteHome())): Applied {
  destination.check();
  const home = destination.base;
  const mapHome = (file: string) => underResolved(configuredHome, home, file) ?? file;
  const spellHome = (file: string) => underResolved(home, configuredHome, file) ?? file;
  const historyPath = path.join(home, HISTORY_FILE);
  assertPlainHistoryFile(historyPath);
  const loaded = loadPlugins(home);
  const history = readHistory(home);
  const historyText = readText(historyPath);
  const restores = new Map<Operation, string[]>();
  const readers = new Map<Operation, Homes>();
  const settingsHomes = new Map<Operation, Homes>();
  const checkedTargets = { files: new Map<string, "codex" | "antigravity" | undefined>(), grokCopies: new Set<string>() };
  const sameSkills = new Map<AgentStep, (now: SkillRecord[]) => boolean>();
  const checked = inspectChangeSet(set, loaded.plugins, library, restores, "locked", readers, settingsHomes, checkedTargets, sameSkills, expected ? shown?.checkedOf(expected) : undefined);
  if (!checked.ok) throw new PackdeckError(`the set is refused and nothing changed: ${checked.refusals.map((item) => `operation ${item.n}: ${item.text}`).join("; ")}`, "REFUSED");
  if (expected !== undefined && expected !== checked.digest) {
    const changes = shown?.changesSince(expected, checked.bound);
    throw new PackdeckError(`what this set would do differs from what was shown, so nothing changed${changes ? `: ${changes}. Review it again` : "; review it again"}`, "CONFLICT");
  }
  const id = newId();
  const folder = saves(home, id);
  const effects = new Set<string>();
  const commands: Applied["commands"] = [];
  const reports: ApplyReport[] = [];
  const keep = (report: ApplyReport | null) => { if (report) reports.push(report); };
  const pluginsPath = path.join(home, PLUGINS_FILE);
  const targets: Target[] = [
    { path: pluginsPath },
    ...host.targets(checked.steps.map((step) => step.op), checked.touchesSettings, checkedTargets).map((item) => ({ ...item, path: mapHome(item.path) })),
  ];
  const refresh = new Set<string>();
  const switches = loadSwitches(home);
  const track = (file: string, flags: Omit<Target, "path"> = {}) => {
    const mapped = mapHome(file);
    if (!targets.some((item) => item.path === mapped)) targets.push({ path: mapped, ...flags });
  };
  for (const { agent } of checked.steps) {
    if (!agent) continue;
    if (agent.writeLogo) track(logoPath(home, agent.record.id.slice(6)));
    for (const root of agent.roots ?? []) {
      refresh.add(root);
      // The scan of a folder a profile holds whole keeps the names that went from it.
      track(path.join(home, "held-names.json"));
      const pack = `installed:${root}`;
      checkInventorySlot(library.homes, root);
      const existingQuarantine = library.held.filter((entry) => entry.packId === pack).map((entry) => entry.id);
      const existingSwitches = switches.filter((item) => item.packId === pack).map((item) => JSON.stringify(item));
      track(path.join(packDir(home, pack), "pack.json"), { pack, existingQuarantine, existingSwitches });
    }
    for (const { only } of agent.restores ?? []) {
      track(path.join(home, "disabled", "manifest.json"));
      const batch = library.held.filter((item) => only.includes(item.id));
      const disabledRoot = path.join(home, "disabled");
      for (const entry of batch) {
        if (!batch.some((other) => other.id !== entry.id && !other.isSymlink && isStrictDescendant(entry.originalPath, other.originalPath))) {
          track(entry.originalPath, { allowsLink: entry.isSymlink });
        }
        const mapped = underResolved(configuredHome, home, entry.quarantinePath)
          ?? underResolved(home, home, entry.quarantinePath);
        const inDisabled = mapped === null ? null : underResolved(disabledRoot, disabledRoot, mapped, home);
        if (inDisabled === null || inDisabled === disabledRoot) {
          throw new PackdeckError(`quarantined skill copy ${entry.quarantinePath} does not belong to this Packdeck library`, "REFUSED");
        }
        track(inDisabled);
      }
    }
  }
  const previous = refresh.size ? agentRegistry(library.homes, loaded.plugins) : undefined;
  const previousRoots = new Set(previous?.homes.skillRoots.map((root) => root.id));
  const after = structuredClone(loaded.plugins);
  const byId = new Map(after.map((plugin) => [plugin.id, plugin]));
  try {
    destination.check();
    const saved = capture(targets, path.join(folder, "before"));
    if (historyText !== null) fs.writeFileSync(path.join(folder, "history.json"), historyText);
    destination.check();
    withPluginWrites(home, () => writeSet(saved), saved.map((item) => [item.path, item.before] as const), (error) => {
      effects.add(`Apply committed, but agent registration stopped: ${error instanceof Error ? error.message : String(error)}`);
    }, () => destination.check());
    for (const report of reports) {
      for (const line of report.effects) effects.add(line);
      commands.push(...report.commands);
    }
  } catch (error) {
    if (!pluginRecoveryPending(home)) {
      try { removeTree(folder, true); } catch { /* The next committed set prunes unused History copies. */ }
    }
    throw error;
  }

  function writeSet(saved: Saved[]) {
    const referenced = () => new Set(host.profiles().flatMap((profile) => profile.members.map((member) => member.packId)));
    const generated = saved.findIndex((item) => item.consent && item.before.startsWith("d:"));
    if (generated !== -1) {
      const item = saved[generated];
      const copy = savedCopy(path.join(folder, "before"), item, generated);
      const staged = path.join(folder, ".generated-copy");
      fs.renameSync(copy, staged);
      // Keep the original directory instances for Restore's ownership checks. Apply writes to the working copy.
      replacePluginPath(item.path, staged, { expected: item.before, retain: copy });
    }
    for (const { op, agent } of checked.steps) {
      destination.check();
      if (agent) {
        for (const { pack, stamps, only } of agent.restores ?? []) host.restoreQuarantined(pack, stamps, only);
        if (agent.writeLogo) saveLogo(home, agent.record.id.slice(6), agent.logo);
        if (op.op === "remove" && agent.record.manifest) byId.delete(agent.record.id);
        else byId.set(agent.record.id, agent.record);
        // A later profile switch in this set must see the same readers as it did in Check.
        if (agent.roots) host.useAgents(readers.get(op)!);
        // A later profile step publishes each skill, and names it in agent settings, from the place this record gives.
        for (const { pack } of agent.restores ?? []) {
          const root = readers.get(op)!.skillRoots.find((item) => `installed:${item.id}` === pack);
          if (root) scanRoot(home, root, referenced());
        }
      } else if (op.op === "add-member") {
        keep(host.addMember(profileNameOf(op.profile)!, { packId: packIdOf(op.pack)!, ...(op.skill === undefined ? {} : { skillName: op.skill }), ...(op.relativePath === undefined ? {} : { relativePath: op.relativePath }) }, settingsHomes.get(op)));
      } else if (op.op === "remove-member") {
        keep(host.removeMember(profileNameOf(op.profile)!, packIdOf(op.pack)!, op.skill, settingsHomes.get(op)));
      } else if (op.op === "add" && op.id.startsWith("profile:")) {
        host.createProfile(profileNameOf(op.id)!);
      } else if (op.op === "add") {
        for (const line of host.confirmDraft(op.draft!)) effects.add(line);
      } else if (op.op === "remove" && op.id.startsWith("profile:")) {
        host.removeProfile(profileNameOf(op.id)!);
      } else if (op.op === "remove") {
        const packId = packIdOf(op.id)!;
        host.restoreQuarantined(packId, restores.get(op) ?? []);
        for (const line of host.removePack(packId)) effects.add(line);
      } else if (op.op === "switch" && op.id.startsWith("profile:")) {
        const name = profileNameOf(op.id)!;
        // A profile already in the state asked for needs no write.
        if (host.profiles().find((profile) => profile.name === name)!.on !== op.enabled) keep(host.switchProfile(name, op.enabled, settingsHomes.get(op)));
      } else if (op.op === "switch") {
        byId.get(op.id)!.enabled = op.enabled;
      } else if (op.op === "set") {
        const target = byId.get(op.id)!;
        target.settings = op.id === CREW_ID ? { source: op.value! } : op.value === null ? {} : { text: op.value, version: String(nextVersion(target.settings, op.id.slice("prompt:".length))) };
      }
    }
    const records = [...byId.values()];
    if (refresh.size) {
      destination.check();
      const { homes, resolved, reserved } = agentRegistry(library.homes, records);
      const scanned = new Map<string, SkillRecord[]>();
      const held = referenced();
      for (const rootId of refresh) {
        const root = homes.skillRoots.find((item) => item.id === rootId);
        const target = saved.find((item) => item.pack === `installed:${rootId}`)!;
        if (previous?.reserved.has(rootId) && !reserved.has(rootId)) target.releasedRoot = true;
        if (root) {
          if (!previousRoots.has(rootId)) target.addedRoot = true;
          scanned.set(rootId, scanRoot(home, root, held));
        } else {
          checkInventorySlot(library.homes, rootId);
          retireInventory(home, `installed:${rootId}`);
        }
      }
      for (const { agent, op } of checked.steps) {
        if (!agent?.record.manifest || op.op !== "add") continue;
        const manifest = byId.get(agent.record.id)?.manifest;
        if (!manifest) continue;
        const actual = resolved.get(manifest);
        const now = (actual?.roots ?? []).flatMap((root) => scanned.get(root.id) ?? rootSkills(root, loadQuarantine(home), { knownName: recordedName(home, root) }));
        if (!actual || JSON.stringify(actual.stamps) !== JSON.stringify(agent.identities) || !sameSkills.get(agent)!(now)) {
          throw new PackdeckError(`${agent.record.name} folders or skills changed during Apply; review this set again`, "CONFLICT");
        }
      }
    }
    const text = serializePlugins(records, loaded.extra);
    // A set that changes no plugin record leaves plugins.json as it was, so a file Packdeck never wrote stays absent.
    if (text !== (loaded.text ?? serializePlugins(loaded.plugins, loaded.extra))) atomicWrite(pluginsPath, text, () => destination.check());
    // A member edit can change a live marketplace plugin without touching its readers' settings files.
    const marketplaceReaders = HARNESSES.filter((spec) =>
      (spec.profile === "claude-marketplace" || spec.profile === "codex-marketplace") &&
      reports.some((report) => report.effects.includes(reloadLine(spec)))).map(({ id }) => id);
    const entry: HistoryEntry = {
      ...(marketplaceReaders.length ? { marketplaceReaders } : {}),
      id,
      at: now.toISOString(),
      ...(set.title ? { title: set.title } : {}),
      summary: checked.steps.map((step) => step.text),
      targets: saved.map((item, index) => {
        const after = pluginExpectedDigest(item.path);
        // Keep library-owned targets in configured-home spelling on disk so copying a linked library and repointing
        // the home link keeps Undo inside the owning library, while external agent paths stay as written.
        const stored = { ...item, path: spellHome(item.path), after };
        if (!item.journal) return stored;
        const beforeJournal = journalView(savedCopy(path.join(folder, "before"), item, index));
        const afterJournal = journalView(item.path);
        return { ...stored, journalValues: true, ...(beforeJournal?.digest === item.before ? { beforeJournal: beforeJournal.reversible } : {}),
          ...(afterJournal?.digest === after ? { afterJournal: afterJournal.reversible } : {}) };
      }),
      ...(checked.note ? { note: checked.note } : {}),
      touchesSettings: checked.touchesSettings,
    };
    atomicWrite(historyPath, JSON.stringify({ ...history, sets: [...history.sets, entry].slice(-history.keep) }, null, 2) + "\n", () => {
      destination.check();
      assertPlainHistoryFile(historyPath);
      if (readText(historyPath) !== historyText) throw new PackdeckError("History changed while this set ran", "CONFLICT");
    });
  }
  // Keep all recovery material while a pending record still names any of it.
  if (pluginRecoveryPending(home)) effects.add("Apply finished; the next Packdeck write will retry recovery cleanup.");
  else try { pruneSaves(home, history.sets, id); } catch { /* the next set tries again */ }
  for (const line of awaitingCleanup(home)) effects.add(line);
  return { id, steps: checked.steps.map((step) => step.text), effects: [...effects], commands, ...(checked.note ? { note: checked.note } : {}) };
}

// Recovery rebuilt the generated folder an interrupted write put back, which gives it new ownership records: the set whose end
// state was that folder now ends in the rebuilt one, so Undo still sees what Packdeck itself left and nothing else.
// A refused Undo's saved copy came back to History after Undo had rebuilt it from the yeses that stand, so the entry's saved
// source is the tree that came back, which Undo's next try checks and rebuilds again.
function sameHomeTarget(home: string, targetPath: string, file: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedFile = path.resolve(file);
  if (resolvedTarget === resolvedFile) return true;
  const rel = path.relative(home, resolvedFile);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  const suffix = `${path.sep}${rel}`;
  if (resolvedTarget.length <= suffix.length) return false;
  const tail = resolvedTarget.slice(-suffix.length);
  if (tail !== suffix && !(process.platform === "win32" && tail.toLowerCase() === suffix.toLowerCase())) return false;
  return sameResolvedDirectory(resolvedTarget.slice(0, -suffix.length), home);
}

onPluginReturned((home, set, file, to) => {
  const historyPath = path.join(home, HISTORY_FILE);
  const text = readText(historyPath);
  if (text === null) return;
  const history = readHistory(home);
  let moved = false;
  for (const entry of history.sets) {
    if (entry.id !== set) continue;
    for (const target of entry.targets) {
      if (sameHomeTarget(home, target.path, file) && target.before !== to) {
        target.before = to;
        moved = true;
      }
    }
  }
  if (moved) atomicWrite(historyPath, JSON.stringify(history, null, 2) + "\n", () => {
    assertPlainHistoryFile(historyPath);
    if (readText(historyPath) !== text) throw new PackdeckError("History changed while recovery rebound it", "CONFLICT");
  });
});

onPluginRebound((home, file, from, to) => {
  const historyPath = path.join(home, HISTORY_FILE);
  const text = readText(historyPath);
  if (text === null) return;
  const history = readHistory(home);
  let moved = false;
  for (const entry of history.sets) {
    for (const target of entry.targets) {
      if (sameHomeTarget(home, target.path, file) && target.after === from) {
        target.after = to;
        moved = true;
      }
    }
  }
  if (moved) atomicWrite(historyPath, JSON.stringify(history, null, 2) + "\n", () => {
    assertPlainHistoryFile(historyPath);
    if (readText(historyPath) !== text) throw new PackdeckError("History changed while recovery rebound it", "CONFLICT");
  });
});

// Drops the Undo copies of sets History no longer names, once nothing is waiting to be recovered from them. One the
// system will not delete, such as a copy holding another account's folder, must not keep the rest.
function pruneSaves(home: string, sets: HistoryEntry[], id: string): void {
  const kept = new Set([...sets.map((item) => item.id), id]);
  for (const name of fs.readdirSync(historyDir(home))) {
    if (kept.has(name)) continue;
    try { removeTree(saves(home, name), true); } catch { /* the next set tries again */ }
  }
}

// A set that writes plain files of its own, such as one harness skill switch, kept in History like a change set so it has
// the same Undo, conflict refusal and interrupted-write recovery. The caller holds the library write lock.
export function applyFileSet(
  configuredHome: string,
  summary: string,
  files: Array<string | Target>,
  write: (home: string) => void,
  now = new Date(),
  destination = publicationHome(configuredHome, lockedWriteHome()),
): string {
  destination.check();
  const home = destination.base;
  const mapHome = (file: string) => underResolved(configuredHome, home, file) ?? file;
  const spellHome = (file: string) => underResolved(home, configuredHome, file) ?? file;
  const historyPath = path.join(home, HISTORY_FILE);
  assertPlainHistoryFile(historyPath);
  const history = readHistory(home);
  const historyText = readText(historyPath);
  const id = newId();
  const folder = saves(home, id);
  const targets = files.map((file) => {
    const target = typeof file === "string" ? { path: file } : file;
    return { ...target, path: mapHome(target.path) };
  });
  try {
    destination.check();
    const saved = capture(targets, path.join(folder, "before"));
    if (historyText !== null) fs.writeFileSync(path.join(folder, "history.json"), historyText);
    destination.check();
    withPluginWrites(home, () => {
      write(home);
      destination.check();
      const entry: HistoryEntry = {
        id,
        at: now.toISOString(),
        summary: [summary],
        touchesSettings: false,
        targets: saved.map((item) => ({ ...item, path: spellHome(item.path), after: pluginExpectedDigest(item.path) })),
      };
      atomicWrite(historyPath, JSON.stringify({ ...history, sets: [...history.sets, entry].slice(-history.keep) }, null, 2) + "\n", () => {
        destination.check();
        assertPlainHistoryFile(historyPath);
        if (readText(historyPath) !== historyText) throw new PackdeckError("History changed while this set ran", "CONFLICT");
      });
    }, saved.map((item) => [item.path, item.before] as const), undefined, () => destination.check());
  } catch (error) {
    if (!pluginRecoveryPending(home)) {
      try { removeTree(folder, true); } catch { /* The next committed set prunes unused History copies. */ }
    }
    throw error;
  }
  if (!pluginRecoveryPending(home)) try { pruneSaves(home, history.sets, id); } catch { /* the next set tries again */ }
  return id;
}

const changed = (item: Saved) => item.undo !== false && item.before !== item.after;

const closedGrokNotice = (dest: string, closed: ClosedFolder): string =>
  insideSource(closed.path, dest)
    ? `${couldNotOpen(closed)}, so it left ${path.basename(dest)} in ${agentName("grok")} as it is. Once you can open it, your next profile switch brings it up to date.`
    : `${couldNotOpen(closed)}, so it left ${agentName("grok")}'s plugins as they are. Once you can open it, your next profile switch brings them up to date.`;

// Undo may leave out an agent's settings file or its Grok Build plugin, because the next switch with the folder open
// writes them from the profiles. Nothing later moves a skill folder back or undoes a switch in one skill's own setting,
// and Undo never skips a missing settings file whose access rules History does not hold.
function leftOutTrouble(home: string, entry: HistoryEntry, item: Saved): string | null {
  if (changed(item) && isSettingsTarget(item, home) && item.after === "-") {
    return `Packdeck cannot preserve access rules for missing settings file ${item.path}`;
  }
  const folder = changed(item) && !item.grokCopy ? leftOutAt(item.path) : undefined;
  if (!folder || (entry.touchesSettings && (item.before === "-" || item.before.startsWith("f:")) && Boolean(item.after?.startsWith("f:")))) return null;
  return `${couldNotOpen(folder)}, and this set changed ${item.path}`;
}

export const CODEX_KEY = /^toml-key:\[(?:marketplaces\.packdeck\]|plugins\.")/;

export interface JournalView { digest: string; reversible: string; unnamed: string; state?: StateFile }

// An earlier version named no value it wrote for a Codex key, and the next write adds one without changing a setting. Only a
// set made by such a version may also match the journal without those values.
const journalStill = (item: Saved, view: { reversible?: string; unnamed?: string }) => item.afterJournal !== undefined &&
  (view.reversible === item.afterJournal || (!item.journalValues && view.unnamed === item.afterJournal));

const stamp = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function reversibleState(state: StateFile) {
  // A later switch reads the agents' own copies again, so a skill the person installed since the set is no reason to
  // refuse Undo.
  const { antigravityCopies, installedCopies, files, ...rest } = state;
  const clean = Object.fromEntries(Object.entries(files).flatMap(([place, book]) => {
    const { codexInstalls, codexCopies, ...owned } = book;
    return codexInstalls?.length && owned.entries.length === 0 ? [] : [[place, owned]];
  }));
  return { rest, clean };
}

// Registration after commit may change install ownership, but never grants Undo permission to replace other settings
// journal entries. An ownership-only book can survive Undo even when the previous journal had no such book.
export function journalView(file: string): JournalView | null {
  checkWriteRoute(file);
  const named = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  const empty = { version: 1, takeovers: [], files: {} };
  if (!named) return { digest: "-", reversible: stamp(empty), unnamed: stamp(empty) };
  if (!named.isFile()) return null;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return null;
    const bytes = fs.readFileSync(fd);
    const text = bytes.toString("utf8");
    const state = JSON.parse(text) as StateFile;
    if (!bytes.equals(Buffer.from(JSON.stringify(state, null, 2) + "\n"))) return null;
    const { rest, clean } = reversibleState(state);
    const unnamed = Object.fromEntries(Object.entries(clean).map(([place, book]) =>
      [place, { ...book, entries: book.entries.map((entry) => CODEX_KEY.test(entry.pointer) ? { ...entry, wrote: undefined } : entry) }]));
    return { digest: `f:${createHash("sha256").update(bytes).digest("hex")}`, reversible: stamp({ ...rest, files: clean }), unnamed: stamp({ ...rest, files: unnamed }), state };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function withoutCodexFillIn(before: StateFile, after: StateFile, writtenFiles: ReadonlySet<string>): StateFile {
  const filledCodexHomes = new Set<string>();
  const files = Object.fromEntries(Object.entries(after.files).map(([place, book]) => {
    const prior = before.files[place];
    if (!prior || writtenFiles.has(book.path) || writtenFiles.has(place)) return [place, book];
    if ((prior.agent !== undefined && prior.agent !== "codex") || book.agent !== "codex") return [place, book];
    const next = { ...book };
    if (prior.agent === undefined) delete next.agent;
    next.entries = next.entries.map((entry, index) => {
      const had = prior.entries[index];
      if (!had || had.pointer !== entry.pointer || !CODEX_KEY.test(entry.pointer)) return entry;
      if (had.wrote !== undefined || typeof entry.wrote !== "string") return entry;
      const { wrote: _filled, ...rest } = entry;
      return rest;
    });
    filledCodexHomes.add(path.dirname(book.path));
    return [place, next];
  }));
  let agentHomes = after.agentHomes;
  if (before.agentHomes && agentHomes?.codex && filledCodexHomes.size > 0) {
    const had = new Set(before.agentHomes.codex);
    const codex = agentHomes.codex.filter((dir) => had.has(dir) || !filledCodexHomes.has(dir));
    if (codex.length !== agentHomes.codex.length) agentHomes = { ...agentHomes, codex };
  }
  return { ...after, files, ...(agentHomes ? { agentHomes } : {}) };
}

// When Packdeck's own write leaves Codex's config.toml untouched and only fills in missing Codex record fields in
// state.json (wrote, agent, or its agentHomes.codex entry), let Undo of sets made beside that older record follow the
// updated journal. Outside edits never run this, and any gap between History and before stops the walk.
export function rebindCodexJournalUpdate(home: string, before: JournalView, expectedState: StateFile, writtenFiles: ReadonlySet<string>): void {
  if (!before.state) return;
  const journalPath = path.join(home, "state.json");
  const expectedBytes = Buffer.from(JSON.stringify(expectedState, null, 2) + "\n");
  const expectedDigest = `f:${createHash("sha256").update(expectedBytes).digest("hex")}`;
  let after: JournalView | null;
  try {
    after = journalView(journalPath);
  } catch {
    return;
  }
  if (!after?.state || after.digest !== expectedDigest || after.reversible === before.reversible) return;
  const stripped = reversibleState(withoutCodexFillIn(before.state, after.state, writtenFiles));
  if (stamp({ ...stripped.rest, files: stripped.clean }) !== before.reversible) return;
  const historyPath = path.join(home, HISTORY_FILE);
  try {
    const historyText = readText(historyPath);
    if (historyText === null) return;
    const history = readHistory(home);
    let moved = false;
    for (let i = history.sets.length - 1; i >= 0; i--) {
      const target = history.sets[i].targets.find((item) => item.journal === true);
      if (!target) continue;
      const matches = target.after === before.digest || (target.afterJournal !== undefined && target.afterJournal === before.reversible);
      if (!matches) break;
      if (changed(target)) {
        target.after = after.digest;
        if (target.afterJournal !== undefined) target.afterJournal = after.reversible;
        moved = true;
        break;
      }
      if (target.undo !== false && target.before === target.after && target.before !== "-") {
        target.before = after.digest;
        target.after = after.digest;
        if (target.beforeJournal !== undefined) target.beforeJournal = after.reversible;
        if (target.afterJournal !== undefined) target.afterJournal = after.reversible;
        moved = true;
        continue;
      }
      break;
    }
    if (moved) {
      atomicWrite(historyPath, JSON.stringify(history, null, 2) + "\n", () => {
        if (readText(historyPath) !== historyText) throw new PackdeckError("History changed while updating Codex journal", "CONFLICT");
      });
    }
  } catch {
    // The settings update itself is done; unreadable History still refuses Undo as usual.
  }
}

// Keep the write lock during preflight: checking a returning copy's name can briefly create
// a folder in the library. Undo restores no files and consumes no History until this passes.
function undoTrouble(home: string, host: Host, entry: HistoryEntry, closedGrok: Map<string, { key: string; closed: ClosedFolder }>): string | null {
  const copies = path.join(saves(home, entry.id), "before");
  const removed: string[] = [];
  const restored = new Map<string, string>();
  let profiles: string | null | undefined;
  for (const [index, item] of entry.targets.entries()) {
    if (isLeftOut(item.path)) {
      const trouble = leftOutTrouble(home, entry, item);
      if (trouble) return trouble;
      continue;
    }
    if (item.grokCopy === true) {
      // A Grok folder a set switched off and on again can hold its old bytes under a new identity: Undo leaves its contents
      // but still binds its ownership record, so it must be the folder Packdeck published.
      const moved = !changed(item) && item.before !== "-" && grokRecordMoved(host, entry, copies, item);
      if (!changed(item) && !moved) continue;
      checkWriteRoute(item.path);
      const unopened = host.grokUndoUnopened(item.path, item.after === "-");
      if (unopened) {
        closedGrok.set(item.path, unopened);
        continue;
      }
      if (moved) {
        const notOwned = grokNotOwned(host, item);
        if (notOwned) return notOwned;
        continue;
      }
      const copy = savedCopy(copies, item, index);
      checkWriteRoute(copy);
      if (item.after === "-") {
        if (fs.lstatSync(item.path, { throwIfNoEntry: false }) !== undefined) {
          return `${path.basename(item.path)} changed after this set (${item.path}); Undo would overwrite that change`;
        }
        if (item.before !== "-" && item.link === undefined && digest(copy) !== item.before) return `the saved copy of ${item.path} is gone or changed`;
        continue;
      }
      let found: string;
      try {
        found = digest(item.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code) {
          const notOwned = grokNotOwned(host, item);
          if (notOwned) return notOwned;
        }
        throw error;
      }
      if (found !== item.after) return `${path.basename(item.path)} changed after this set (${item.path}); Undo would overwrite that change`;
      if (item.before !== "-" && item.link === undefined && digest(copy) !== item.before) return `the saved copy of ${item.path} is gone or changed`;
      const notOwned = grokNotOwned(host, item);
      if (notOwned) return notOwned;
      continue;
    }
    // Re-registering a reader must not claim a slot filled outside History, even when it was empty.
    if (item.releasedRoot && item.pack) checkPackSlot(home, item.pack);
    // An empty new root may have gained a skill and a dependent after Apply, without
    // having had an inventory file on either side of this set.
    if (!changed(item)) {
      if (item.addedRoot && item.pack) removed.push(item.pack);
      continue;
    }
    checkWriteRoute(item.path);
    const copy = savedCopy(copies, item, index);
    checkWriteRoute(copy);
    const found = digest(item.path);
    if (found !== item.after) {
      const view = item.afterJournal === undefined ? null : journalView(item.path);
      if (!view || view.digest !== found || !journalStill(item, view)) return `${path.basename(item.path)} changed after this set (${item.path}); Undo would overwrite that change`;
      item.after = found;
    }
    if (item.before !== "-" && item.link === undefined && digest(copy) !== item.before) return `the saved copy of ${item.path} is gone or changed`;
    if (item.pack !== undefined) {
      if (item.before === "-") removed.push(item.pack);
      else restored.set(item.pack, item.path);
    }
    if (path.resolve(item.path) === path.resolve(home, "profiles.json")) profiles = item.before === "-" ? null : fs.readFileSync(copy, "utf8");
  }
  const dependency = host.undoTrouble(removed, restored, profiles,
    new Set(entry.targets.flatMap((item) => item.existingQuarantine ?? [])),
    new Set(entry.targets.flatMap((item) => item.existingSwitches ?? [])));
  if (dependency) return dependency;
  // Name a dependency first. Even without one, unregistering a root would orphan a later scan.
  for (const item of entry.targets) {
    if ((!item.addedRoot && !item.releasedRoot) || changed(item)) continue;
    checkWriteRoute(item.path);
    if (digest(item.path) !== item.after) return `pack.json changed after this set (${item.path}); Undo would conflict with the later inventory`;
  }
  return null;
}

// Whether this set changed the ownership record of a Grok folder whose bytes it left as they were, as when it switched
// the profile off and on again: the saved journal holds the record as it was, and the folder now has another identity.
function grokRecordMoved(host: Host, entry: HistoryEntry, copies: string, item: Saved): boolean {
  const index = entry.targets.findIndex((target) => target.journal === true && changed(target));
  if (index < 0) return false;
  const { key, recorded } = host.grokCustody(item.path);
  const copy = savedCopy(copies, entry.targets[index], index);
  let before: { identity: string; hash: string } | undefined;
  if (entry.targets[index].before !== "-") before = (JSON.parse(fs.readFileSync(copy, "utf8")) as StateFile).grokPlugins?.[key];
  return before?.identity !== recorded?.identity || before?.hash !== recorded?.hash;
}

// Undo touches a Grok Build folder only while it is still the one Packdeck published: the recorded identity and bytes,
// as ordinary switching requires, not bytes alone, so a folder someone else put there is left as it is.
function grokNotOwned(host: Host, item: Saved): string | null {
  if (item.after === "-") return null;
  const { custody, recorded } = host.grokCustody(item.path);
  if (recorded && custody && recorded.identity === custody.identity && recorded.hash === custody.hash) return null;
  return `${item.path} is no longer the ${agentName("grok")} plugin folder Packdeck published, so Undo leaves it alone`;
}

// A restored Grok folder is a new copy, so its ownership record takes the folder's identity as it stands; a folder that
// is gone loses its record.
function withGrokCustody(text: string | null, folders: Map<string, { key: string; custody: { identity: string; hash: string } | null }>): string | undefined {
  if (text === null || folders.size === 0) return undefined;
  const state = JSON.parse(text) as StateFile;
  let touched = false;
  for (const { key, custody } of folders.values()) {
    if (!state.grokPlugins?.[key]) continue;
    touched = true;
    // The identity is the one read right after Undo installed the checked bytes, or the verified owned folder it left in place.
    if (custody) state.grokPlugins = { ...state.grokPlugins, [key]: custody };
    else {
      const { [key]: _gone, ...rest } = state.grokPlugins ?? {};
      state.grokPlugins = rest;
    }
  }
  return touched ? JSON.stringify(state, null, 2) + "\n" : undefined;
}

// saved with everything about a place left out as it stands in now.
const keepLeftOut = <T,>(saved: Record<string, T> = {}, now: Record<string, T> = {}, held: ReadonlySet<string> = new Set()): Record<string, T> => ({
  ...Object.fromEntries(Object.entries(saved).filter(([place]) => !(isLeftOut(place) || held.has(place)) || now[place] !== undefined)),
  ...Object.fromEntries(Object.entries(now).filter(([place]) => isLeftOut(place) || held.has(place))),
});

function restoreJournal(copy: string | null, native: ReturnType<Host["undoOwnership"]>, heldGrok: ReadonlySet<string>): string | undefined {
  const state = copy === null ? { version: 1, files: {}, takeovers: [] } as StateFile : JSON.parse(fs.readFileSync(copy, "utf8")) as StateFile;
  const before = JSON.stringify(state);
  // What the saved journal says about a folder left out is older than what is in it.
  native.restoreCopies(state);
  state.files = keepLeftOut(state.files, native.files);
  if (state.antigravityCopies) state.antigravityCopies = keepLeftOut(state.antigravityCopies, native.antigravityCopies);
  if (state.grokPlugins || Object.keys(native.grokPlugins ?? {}).length) state.grokPlugins = { ...keepLeftOut(state.grokPlugins, native.grokPlugins, heldGrok), ...native.grokPlugins };
  for (const [file, nativeBook] of Object.entries(native.files)) {
    const book = (state.files[file] ??= nativeBook);
    book.backup ??= nativeBook.backup;
    if (nativeBook.codexInstalls?.length) {
      book.codexInstalls = [...new Set([...(book.codexInstalls ?? []), ...nativeBook.codexInstalls])];
      book.codexCopies = { ...book.codexCopies, ...nativeBook.codexCopies };
    }
    for (const entry of nativeBook.entries) {
      const at = book.entries.findIndex(({ pointer }) => pointer === entry.pointer);
      // Keep raw list snapshots last so Restore undoes them before per-item entries.
      if (entry.pointer.startsWith("tarr-raw:")) {
        if (at !== -1) book.entries.splice(at, 1);
        book.entries.push(entry);
      } else if (at === -1) book.entries.push(entry);
      else book.entries[at] = entry;
    }
  }
  // Keep recorded Codex wrote values on entries whose settings file Undo did not revert.
  for (const [file, recorded] of Object.entries(native.codexWrote ?? {})) {
    const book = state.files[file];
    if (!book) continue;
    for (const entry of book.entries) {
      if (entry.wrote !== undefined) continue;
      const value = recorded[entry.pointer];
      if (value && value.before === entry.before) entry.wrote = value.wrote;
    }
  }
  if (Object.keys(native.antigravityCopies ?? {}).length) state.antigravityCopies = { ...state.antigravityCopies, ...native.antigravityCopies };
  if (native.agentHomes) {
    // Spread first: the Grok Build homes on record are the saved journal's own, in the order it wrote them, and those of the copies Undo leaves.
    state.agentHomes = {
      ...state.agentHomes,
      codex: [...new Set([...(state.agentHomes?.codex ?? []), ...native.agentHomes.codex])],
      gemini: [...new Set([...(state.agentHomes?.gemini ?? []), ...native.agentHomes.gemini])],
      ...(native.agentHomes.grok?.length ? { grok: [...new Set([...(state.agentHomes?.grok ?? []), ...native.agentHomes.grok])] } : {}),
      ...(native.agentHomes.claude?.length ? { claude: [...new Set([...(state.agentHomes?.claude ?? []), ...native.agentHomes.claude])] } : {}),
    };
  }
  return JSON.stringify(state) === before ? undefined : JSON.stringify(state, null, 2) + "\n";
}

const LIBRARY_TARGET_NAMES = new Set([
  PLUGINS_FILE, "profiles.json", "held-names.json", "approvals.json",
  "switches.json", "harness-switches.json", "state.json",
]);

const LEGACY_HARNESS_SETTINGS_NAMES = new Set(["settings.json", "config.toml"]);

function isKnownLibraryTarget(item: Saved): boolean {
  if (item.journal || item.backups || item.consent || item.pack !== undefined) return true;
  const base = path.basename(item.path);
  if (LIBRARY_TARGET_NAMES.has(base)) return true;
  const parent = path.basename(path.dirname(item.path));
  if (parent === "disabled" || parent === "drafts") return true;
  return base === "logo" && path.basename(path.dirname(path.dirname(item.path))) === "agents";
}

function resolvedKey(file: string): string {
  const full = path.resolve(file);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function readLegacyHarnessSwitchFiles(home: string): ReadonlySet<string> {
  const recordPath = path.join(home, "harness-switches.json");
  let fd: number | undefined;
  try {
    const named = fs.lstatSync(recordPath, { bigint: true, throwIfNoEntry: false });
    if (!named?.isFile()) return new Set();
    fd = fs.openSync(recordPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) return new Set();
    const parsed = JSON.parse(fs.readFileSync(fd, "utf8")) as { version?: unknown; switches?: unknown };
    if (parsed?.version !== 1 || !Array.isArray(parsed.switches)) return new Set();
    const files = new Set<string>();
    for (const item of parsed.switches) {
      if (item && typeof item === "object" && typeof (item as { file?: unknown }).file === "string") {
        files.add(resolvedKey((item as { file: string }).file));
      }
    }
    return files;
  } catch {
    return new Set();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function undoNewest(configuredHome: string, host: Host, expected?: string, destination = publicationHome(configuredHome, lockedWriteHome())): { id: string; steps: string[]; effects: string[]; commands: ApplyReport["commands"] } {
  destination.check();
  const home = destination.base;
  const ownedTarget = (file: string) => underResolved(configuredHome, home, file) ?? underResolved(home, home, file);
  const mapHome = (file: string) => ownedTarget(file) ?? file;
  assertCommandsStopped(home);
  const historyPath = path.join(home, HISTORY_FILE);
  assertPlainHistoryFile(historyPath);
  const history = readHistory(home);
  const newest = history.sets.at(-1);
  if (!newest) throw new PackdeckError("there is no set to undo", "NOT_FOUND");
  const entry = structuredClone(newest);
  const harnessRecordPath = path.join(home, "harness-switches.json");
  // Registered-harness switches run through applyFileSet (touchesSettings: false) and pair this library's
  // harness-switches.json with one settings.json or config.toml file; pre-settingsFile entries omit the flag.
  const isLegacyHarnessSwitchEntry = !entry.touchesSettings
    && entry.targets.length === 2
    && entry.targets.some((item) => ownedTarget(item.path) === harnessRecordPath && changed(item) && Boolean(item.after?.startsWith("f:")));
  let legacyHarnessFiles: ReadonlySet<string> | undefined;
  for (const item of entry.targets) {
    const mapped = ownedTarget(item.path);
    if (mapped !== null) {
      item.path = mapped;
      continue;
    }
    // Any target outside both the configured home and the pinned library is allowed only when it is an explicit
    // external target, a legacy pre-settingsFile agent settings entry, or a legacy pre-settingsFile registered-harness
    // switch target recorded in this library's harness-switches.json, never an unmarked library file from another home.
    const explicitExternal = Boolean(item.settingsFile || item.agentSettings !== undefined || item.grokCopy || item.allowsLink !== undefined);
    const legacyHarnessSettings = isLegacyHarnessSwitchEntry
      && !isKnownLibraryTarget(item)
      && isSettingsTarget(item, home)
      && LEGACY_HARNESS_SETTINGS_NAMES.has(path.basename(item.path))
      && (legacyHarnessFiles ??= readLegacyHarnessSwitchFiles(home)).has(resolvedKey(item.path));
    const legacyExternalSettings = (entry.touchesSettings && !isKnownLibraryTarget(item) && isSettingsTarget(item, home))
      || legacyHarnessSettings;
    if (!explicitExternal && !legacyExternalSettings) {
      throw new PackdeckError(`Undo is refused and nothing changed: ${item.path} does not belong to this Packdeck library`, "REFUSED");
    }
  }
  if (expected !== undefined && expected !== entry.id) throw new PackdeckError("a newer set was applied since this History was read, so nothing changed; look at it again", "CONFLICT");
  const closedGrok = new Map<string, { key: string; closed: ClosedFolder }>();
  const trouble = undoTrouble(home, host, entry, closedGrok);
  if (trouble) throw new PackdeckError(`Undo is refused and nothing changed: ${trouble}`, "REFUSED");
  const isSkipped = (item: Saved) => isLeftOut(item.path) || closedGrok.has(item.path);
  const reverted = (item: Saved) => changed(item) && !isSkipped(item);
  const heldGrokKeys = new Set([...closedGrok.values()].map(({ key }) => key));
  const heldAbsentGrok = new Set<string>();
  const hasClosedKey = (key: string) => [...closedGrok.values()].some((item) => item.key === key);
  for (const key of entry.grokHeldAbsent ?? []) {
    if (entry.targets.some((item) => item.grokCopy && changed(item) && host.grokRecord(item.path).key === key)) continue;
    if (host.grokRecord(key).recorded) continue;
    heldAbsentGrok.add(key);
    heldGrokKeys.add(key);
    if (entry.touchesSettings && !isLeftOut(key) && !hasClosedKey(key)) {
      const unopened = host.grokUndoUnopened(key, true);
      if (unopened) closedGrok.set(key, unopened);
    }
  }
  if (entry.touchesSettings) {
    for (const { dest, key, closed } of host.grokClosedRecorded()) {
      if (hasClosedKey(key)) continue;
      closedGrok.set(dest, { key, closed });
      heldGrokKeys.add(key);
    }
  }
  const folder = saves(home, entry.id);
  const historyText = readText(historyPath);
  const earlierPath = path.join(folder, "history.json");
  checkWriteRoute(earlierPath);
  assertPlainHistoryFile(earlierPath);
  const earlier = readText(earlierPath);
  const ownership = host.undoOwnership(new Set(entry.targets.filter(reverted).map(({ path: file }) => path.resolve(file))), heldGrokKeys);
  const effects: string[] = [];
  const restoredFiles: string[] = [];
  const deniedClosed = new Set<string>();
  destination.check();
  withPluginWrites(home, () => {
    const copies = path.join(folder, "before");
    // Undo sends no command, so after one that puts settings or plugins back, the next switch asks for every install again.
    if (entry.touchesSettings) forgetInstalls(home);
    const isSettings = (item: Saved) => isSettingsTarget(item, home);
    const isGrokSettings = (item: Saved) => !item.agentSettings && isSettings(item) && host.isGrokSettings(item.path);
    const special = (item: Saved) => Boolean(item.journal || item.backups || item.consent || item.agentSettings || isGrokSettings(item) || item.grokCopy);
    putBack(entry.targets, copies, (item) => !reverted(item) || special(item) || isSettings(item));
    putBackSettings(entry.targets, copies, (item) => !reverted(item) || special(item) || !isSettings(item));
    // Put Grok Build's config.toml back before refreshing or rebuilding plugins so hook deduplication sees the settings
    // Undo leaves behind, while keeping any closed or held-absent plugin entries in that home untouched.
    const heldGrokPaths = new Set([...closedGrok.keys(), ...heldAbsentGrok]);
    putBackSettings(entry.targets, copies, (item) => !reverted(item) || !isGrokSettings(item), (item, copyBytes) => {
      const text = copyBytes === undefined ? "" : copyBytes.toString("utf8");
      const checked = host.safeUndoGrokSettings(item.path, text, heldGrokPaths);
      if (!checked.held) return undefined;
      if (checked.journal) ownership.files[checked.journal.path] = checked.journal;
      return checked.text;
    });
    // The saved generated tree once Undo has checked or rebuilt it: what the plugins it puts back are verified against.
    const verifiedGenerated: { root: string; copy: string }[] = [];
    const grokHooks = new Map<string, Buffer | null>();
    putBack(entry.targets, copies, (item) => !reverted(item) || item.consent !== true, (item, copy) => {
      if (item.before === "-") return undefined;
      // Only a checked or rebuilt tree ever reaches the path agents can read.
      watchPluginCopy(copy, item.before);
      effects.push(...host.refreshUndoPlugins(path.dirname(copy), grokHooks));
      verifiedGenerated.push({ root: item.path, copy });
      return copy;
    });
    // A Grok Build folder is Grok's own form of its generated plugin, so it is never compared with that plugin whole. Undo
    // projects it from the generated plugin just checked or rebuilt from current approvals and personal hooks. A plugin
    // whose profile is gone stays out.
    const generatedFor = (item: Saved) => path.join(home, "generated", "marketplace", "plugins", path.basename(item.path));
    // The digest the generated plugin must have: the tree this transaction verified when Undo restores the generated
    // folder, and otherwise the recorded end of the set while the whole folder still matches it. A live scan alone could
    // be of a folder that changed since.
    // When the generated folder was not restored it must still be what History recorded: it is read once, so the folder's
    // digest and each plugin's come from the same bytes.
    const unchangedRead = (() => {
      let read: { whole: string; below: Map<string, string> } | undefined;
      return () => read ??= (() => {
        const whole = path.join(home, "generated");
        const grok = entry.targets.filter((item) => item.grokCopy === true);
        const parts = grok.map((item) => path.relative(whole, generatedFor(item)).split(path.sep));
        const once = treeDigests(whole, parts);
        return { whole: once.whole, below: new Map(grok.map((item, index) => [item.path, once.below[index]])) };
      })();
    })();
    const verifiedFor = (item: Saved): string => {
      const generated = generatedFor(item);
      const via = verifiedGenerated.find(({ root }) => path.relative(root, generated).split(path.sep)[0] !== "..");
      if (via) return pluginExpectedDigest(path.join(via.copy, path.relative(via.root, generated)));
      const whole = entry.targets.find((target) => target.path === path.join(home, "generated"));
      const read = unchangedRead();
      const digestOf = read.below.get(item.path);
      if (!whole || read.whole !== whole.after || digestOf === undefined) throw new PackdeckError(`the generated plugin for ${item.path} could not be verified`);
      return digestOf;
    };
    // What Undo installed for each Grok folder: the digest and custody of the copy it staged. The replacement keeps that
    // folder's identity, so ownership is recorded for that folder and no other.
    const installed = new Map<string, { digest: string; custody: { identity: string; hash: string } | null }>();
    let writeGrokCopy: ReturnType<Host["grokCopies"]> | undefined;
    // Switching another profile may have left this one byte-for-byte unchanged. Only refresh a folder we
    // still own whose saved hooks now conflict with the person's settings. Track it like any other replacement.
    const refresh = new Set<Saved>();
    const journal = entry.targets.find((item) => item.journal);
    let refreshedJournalView: string | undefined;
    for (const item of entry.targets) {
      if (!journal || !item.grokCopy || changed(item) || item.before === "-" || isSkipped(item)) continue;
      const expected = grokHooks.get(path.basename(item.path));
      if (expected === undefined) continue;
      const unopened = host.grokUndoUnopened(item.path, false);
      if (unopened) {
        closedGrok.set(item.path, unopened);
        heldGrokKeys.add(unopened.key);
        continue;
      }
      if (grokNotOwned(host, item)) continue;
      const hooks = path.join(item.path, "hooks", "hooks.json");
      const actual = readText(hooks);
      if ((expected?.toString("utf8") ?? null) === actual) continue;
      watchPluginCopy(item.path, item.before);
      refresh.add(item);
    }
    if (refresh.size && journal && !changed(journal) && journal.before !== "-") {
      const found = digest(journal.path);
      let liveJournal = journal.after!;
      if (found !== liveJournal) {
        const view = journal.afterJournal === undefined ? null : journalView(journal.path);
        if (!view || view.digest !== found || !journalStill(journal, view)) {
          throw new PackdeckError(`${path.basename(journal.path)} changed after this set (${journal.path}); Undo would overwrite that change`, "CONFLICT");
        }
        liveJournal = found;
      }
      watchPluginCopy(journal.path, liveJournal);
      refreshedJournalView = journal.beforeJournal ?? journalView(journal.path)?.reversible;
      journal.after = liveJournal;
      refresh.add(journal);
    }
    const restoring = (item: Saved) => reverted(item) || refresh.has(item);
    const isRefresh = (item: Saved) => refresh.has(item);
    putBack(entry.targets, copies, (item) => !restoring(item) || item.grokCopy !== true || (item.before !== "-" && verifiedFor(item) === "-"), (item, copy, staged) => {
      if (item.before === "-") return undefined;
      const generated = generatedFor(item);
      const read = fs.mkdtempSync(path.join(folder, "grok-"));
      let hash: string;
      try {
        const source = path.join(read, path.basename(generated));
        fs.cpSync(generated, source, { recursive: true, verbatimSymlinks: true });
        // The bytes read here are what is checked: a plugin that changed after Undo verified it, before or during the copy, differs.
        if (digest(source) !== verifiedFor(item)) throw new PackdeckError(`the plugin for ${item.path} changed after Undo checked it, or while it was copied`, "CONFLICT");
        hash = (writeGrokCopy ??= host.grokCopies())(source, staged);
      } finally {
        removeTree(read, true);
      }
      const made = { digest: digest(staged), custody: host.grokCustody(staged).custody };
      if (made.custody?.hash !== hash) throw new PackdeckError(`the plugin Undo staged for ${item.path} changed while it was made`, "CONFLICT");
      installed.set(item.path, made);
      return staged;
    }, (item, replacement) => {
      const refused = grokNotOwned(host, item);
      if (refused) throw new PackdeckError(refused, "REFUSED");
      const made = installed.get(item.path);
      if (made && replacement !== undefined) {
        const now = host.grokCustody(replacement).custody;
        if (digest(replacement) !== made.digest || !now || !made.custody || now.identity !== made.custody.identity || now.hash !== made.custody.hash) {
          throw new PackdeckError(`the plugin Undo staged for ${item.path} changed before it was installed`, "CONFLICT");
        }
      }
    }, isRefresh);
    // What each Grok folder Undo leaves behind is, with the identity the ownership record must bind to.
    const grokBound = new Map<string, { key: string; custody: { identity: string; hash: string } | null }>();
    for (const item of entry.targets) {
      if (item.grokCopy !== true || item.before === "-" || isSkipped(item)) continue;
      const { key, custody: live } = host.grokCustody(item.path);
      const made = installed.get(item.path);
      if (made) {
        if (digest(item.path) !== made.digest || !live || !made.custody || live.identity !== made.custody.identity || live.hash !== made.custody.hash) {
          throw new PackdeckError(`${item.path} is not the plugin Undo installed`, "CONFLICT");
        }
        grokBound.set(item.path, { key, custody: made.custody });
      } else if (!changed(item)) {
        if (!grokRecordMoved(host, entry, copies, item)) continue;
        const refused = grokNotOwned(host, item);
        if (refused) throw new PackdeckError(refused, "REFUSED");
        grokBound.set(item.path, { key, custody: live });
      } else grokBound.set(item.path, { key, custody: live });
    }
    putBackSettings(entry.targets, copies, (item) => !reverted(item) || !item.agentSettings, (item, copyBytes) => {
      const checked = host.safeUndoAgentSettings(item.agentSettings!, item.path, copyBytes === undefined ? "" : copyBytes.toString("utf8"));
      if (checked.held.length === 0) return undefined;
      for (const closed of checked.denied ?? []) deniedClosed.add(closed);
      effects.push(...checked.held);
      if (checked.journal) ownership.files[checked.journal.path] = checked.journal;
      return checked.text;
    }, (item, replacementText) => {
      if (item.agentSettings === "antigravity") host.confirmUndoAntigravitySettings(item.path, replacementText);
    });
    putBack(entry.targets, copies, (item) => !restoring(item) || !(item.journal || item.backups), (item, copy, staged) => {
      if (item.journal) {
        const source = refresh.has(item) ? item.path : copy;
        const restored = restoreJournal(item.before === "-" ? null : source, ownership, heldGrokKeys);
        const base = restored ?? (item.before === "-" ? null : fs.readFileSync(source, "utf8"));
        const text = withGrokCustody(base, grokBound) ?? restored;
        if (text === undefined) return undefined;
        preparePluginCopy(staged, [heldFile(text)]);
        fs.writeFileSync(staged, text, { flag: "wx" });
        return staged;
      }
      const backups = [...new Set(Object.values(ownership.files).flatMap((book) => book.backup ? [mapHome(book.backup)] : []))];
      if (backups.length === 0) return undefined;
      preparePluginCopy(staged, [...(item.before === "-" ? [heldFolder()] : heldIn(copy)), ...backups.flatMap((backup) => heldIn(backup, path.basename(backup)))]);
      if (item.before === "-") fs.mkdirSync(staged);
      else fs.cpSync(copy, staged, { recursive: true, verbatimSymlinks: true });
      for (const backup of backups) {
        checkWriteRoute(backup);
        if (path.dirname(backup) !== item.path || !digest(backup).startsWith("f:")) throw new PackdeckError(`the backup for a verified native install could not be checked: ${backup}`);
        const target = path.join(staged, path.basename(backup));
        if (digest(target) === "-") fs.copyFileSync(backup, target, fs.constants.COPYFILE_EXCL);
        else if (digest(target) !== digest(backup)) throw new PackdeckError(`the older backup differs from the backup a native install needs: ${backup}`);
      }
      return staged;
    }, undefined, isRefresh);
    if (entry.touchesSettings) {
      for (const item of entry.targets.filter(restoring)) {
        if ((item.agentSettings || isGrokSettings(item)) && pluginExpectedDigest(item.path) === item.after) continue;
        restoredFiles.push(item.path);
        if (item.grokCopy) effects.push(reloadLine(HARNESSES.find((spec) => spec.profile === "grok-copy")!));
        if (item.consent && Array.isArray(entry.marketplaceReaders)) {
          for (const spec of HARNESSES) if (entry.marketplaceReaders.includes(spec.id)) effects.push(reloadLine(spec));
        }
      }
    }
    const guardHistory = () => {
      destination.check();
      assertPlainHistoryFile(historyPath);
      if (readText(historyPath) !== historyText) throw new PackdeckError("History changed while Undo was running", "CONFLICT");
    };
    if (earlier === null) {
      guardHistory();
      replacePluginPath(historyPath);
    } else {
      const file = JSON.parse(earlier) as HistoryFile;
      const live = new Map(history.sets.map((saved) => [saved.id, saved]));
      const nextJournal = journal && restoring(journal) ? journalView(journal.path) : null;
      const savedJournal = journal ? journalView(savedCopy(copies, journal, entry.targets.indexOf(journal))) : null;
      // An earlier set meets a file left out as this set left it.
      const replacements = entry.targets.filter((item) => (restoring(item) && special(item)) || (changed(item) && isSkipped(item))).map((item) => ({
        ...item,
        beforeJournal: item.beforeJournal ?? (item === journal ? refreshedJournalView : undefined),
        beforeUnnamed: item === journal && savedJournal?.digest === item.before ? savedJournal.unnamed : undefined,
        restored: isSkipped(item) ? item.after! : pluginExpectedDigest(item.path),
      }));
      const usable = file.sets.filter((item) => fs.existsSync(saves(home, item.id))).map((item) => {
        const current = live.get(item.id) ?? item;
        return {
          ...item,
          targets: current.targets,
          ...(current.grokHeldAbsent?.length ? { grokHeldAbsent: current.grokHeldAbsent } : {}),
        };
      });
      const active = new Map(replacements.map((one) => [mapHome(one.path), one]));
      const carryAbsent = new Set<string>(heldAbsentGrok);
      for (const item of entry.targets) {
        if (item.grokCopy && item.after === "-" && closedGrok.has(item.path)) {
          carryAbsent.add(closedGrok.get(item.path)!.key);
        }
      }
      for (const { key, custody } of grokBound.values()) {
        if (custody) carryAbsent.delete(key);
      }
      for (let i = usable.length - 1; i >= 0 && (active.size > 0 || carryAbsent.size > 0); i--) {
        const originalTargets = usable[i].targets;
        // Carry plugins held absent across older sets that did not change them so an older Undo cannot revive stale
        // ownership or re-enable an absent plugin on disk, whether ~/.grok/plugins stays closed or reopens first.
        let grokHeldAbsent = usable[i].grokHeldAbsent ? [...usable[i].grokHeldAbsent!] : [];
        for (const key of [...carryAbsent]) {
          const matching = originalTargets.find((target) => target.grokCopy && host.grokRecord(target.path).key === key);
          if (matching && changed(matching)) {
            carryAbsent.delete(key);
          } else if (usable[i].touchesSettings) {
            if (!grokHeldAbsent.includes(key)) grokHeldAbsent.push(key);
          }
        }
        const restoresAbsentGrokIn = (settingsPath: string) => {
          const pluginsDir = path.join(path.dirname(settingsPath), "plugins");
          return originalTargets.some((target) => {
            if (!target.grokCopy || target.undo === false || target.before === "-") return false;
            if (host.grokRecord(target.path).key !== host.grokRecord(path.join(pluginsDir, path.basename(target.path))).key) return false;
            if (target.after === "-") return true;
            const one = active.get(mapHome(target.path));
            return Boolean(one && one.before === target.after && one.restored === "-");
          });
        };
        usable[i] = {
          ...usable[i],
          ...(grokHeldAbsent.length ? { grokHeldAbsent: grokHeldAbsent.sort() } : {}),
          targets: originalTargets.map((target) => {
            const targetKey = mapHome(target.path);
            const one = active.get(targetKey);
            if (!one) return target;
            // Rebasing a known safe adjustment must not bless edits that happened outside recorded sets.
            const matches = one.before === target.after || journalStill(target, { reversible: one.beforeJournal, unnamed: one.beforeUnnamed });
            if (!matches) {
              active.delete(targetKey);
              return target;
            }
            if (changed(target) || (isGrokSettings(target) && restoresAbsentGrokIn(target.path))) {
              active.delete(targetKey);
              const rebasedJournal = target.journal && target.afterJournal !== undefined && nextJournal?.digest === one.restored
                ? { afterJournal: nextJournal.reversible } : {};
              return { ...target, after: one.restored, ...rebasedJournal };
            }
            if ((target.grokCopy || target.journal) && target.undo !== false && target.before === target.after && target.before !== "-") {
              const rebasedJournal = target.journal && nextJournal?.digest === one.restored
                ? { beforeJournal: nextJournal.reversible, afterJournal: nextJournal.reversible } : {};
              return { ...target, before: one.restored, after: one.restored, ...rebasedJournal };
            }
            return target;
          }),
        };
      }
      const unchanged = JSON.stringify(usable) === JSON.stringify(file.sets);
      atomicWrite(historyPath, unchanged ? earlier : JSON.stringify({ ...file, sets: usable }, null, 2) + "\n", guardHistory);
    }
  }, entry.targets.filter((item) => reverted(item) || item.addedRoot || item.releasedRoot).map((item) => [item.path, item.after!] as const), undefined, () => destination.check());
  if (pluginRecoveryPending(home)) effects.push("Undo finished; the next Packdeck write will retry recovery cleanup.");
  else try {
    removeTree(folder, true);
    // A History with no set left is the state before the first set, which had no copies folder.
    if (earlier === null) fs.rmdirSync(historyDir(home));
  } catch { /* other copies remain */ }
  effects.push(...awaitingCleanup(home));
  for (const [dest, { closed }] of closedGrok) effects.push(closedGrokNotice(dest, closed));
  if (entry.touchesSettings) effects.push(...host.notices(restoredFiles, deniedClosed));
  return { id: entry.id, steps: entry.summary, effects: [...new Set(effects)], commands: [] };
}

export function describeHistory(home: string): { keep: number; sets: Array<Pick<HistoryEntry, "id" | "at" | "title" | "summary" | "note" | "touchesSettings">> } {
  const history = readHistory(home);
  return { keep: history.keep, sets: history.sets.map(({ id, at, title, summary, note, touchesSettings }) => ({ id, at, ...(title ? { title } : {}), summary, touchesSettings, ...(note ? { note } : {}) })).reverse() };
}

// How a plugin shows in lists: packs and profiles from the library, everything else from plugins.json.
export function listAll(home: string, library: Library): Plugin[] {
  const plugins = loadPlugins(home).plugins.filter((item) => !item.removed);
  agentRegistry(library.homes, plugins);
  for (const item of plugins) if (item.kind === "agent" && item.settings.logo) item.logo = readLogo(home, item.id.slice(6), item.settings.logo);
  return [...plugins, ...libraryPlugins(library)];
}

// A link's source id, as the list names it.
export function linkSourceId(source: { kind: string; remote?: string }): string {
  if (source.kind === "git") {
    try {
      const host = new URL(source.remote ?? "").hostname.toLowerCase();
      return host === "github.com" || host === "www.github.com" ? "github" : "git";
    } catch {
      return "git";
    }
  }
  return source.kind;
}

// A draft's report as shown: findings whose warning is muted are left out and the count follows. The report kept on disk
// is whole, so Save and the typed yes read the same findings whether a warning is shown or not.
export function mutedReport<T>(value: T, off: Set<string>, selection?: string[]): T {
  if (value === null || typeof value !== "object" || off.size === 0) return value;
  const record = value as Record<string, unknown>;
  // Only the report-bearing fields of a draft, a build preview, or a Send result are projected.
  const chosen = Array.isArray(record.selection) ? record.selection as string[] : selection;
  let shown = record;
  for (const key of ["checks", "preview", "draft", "check"]) {
    const original = record[key];
    const display = mutedReport(original, off, key === "checks" ? chosen : undefined);
    if (display !== original) shown = { ...shown, [key]: display };
  }
  if (!Array.isArray(record.findings)) return shown as T;
  let muted = 0;
  const findings = (record.findings as Finding[]).filter((finding) => {
    if (finding.severity !== "warning" || finding.blocking || !off.has(`warning:${finding.rule}`)) return true;
    if (!chosen || !finding.skill || chosen.includes(finding.skill)) muted++;
    return false;
  });
  return findings.length === record.findings.length ? shown as T : {
    ...shown, findings, warnings: typeof record.warnings === "number" ? record.warnings - muted : record.warnings, muted,
  } as T;
}
