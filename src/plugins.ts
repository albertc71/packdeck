import fs from "node:fs";
import path from "node:path";
import { listPrompts, getPrompt, promptPlaceholders, UNTRUSTED_SENTENCE } from "./prompts.ts";
import { encodePackId } from "./paths.ts";
import { PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { PackRecord, Profile, ProfileMember } from "./types.ts";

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
}

export const PLUGINS_FILE = "plugins.json";
export const HISTORY_FILE = "plugin-history.json";
// How many applied sets History keeps; a set older than this can no longer be undone.
export const HISTORY_KEEP = 20;
export const MAX_OPERATIONS = 200;

type Registered = Omit<Plugin, "enabled" | "settings" | "origin" | "locked"> & { locked?: boolean };

const AGENTS: Array<[string, string]> = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["antigravity", "Antigravity"],
  ["grok", "Grok Build"],
  ["cursor", "Cursor"],
  ["pi", "Pi"],
];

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
    ...LINK_SOURCES.map(([name, label, detail]) => make(`link-source:${name}`, "link-source", label, detail)),
    ...WARNINGS.map(([name, label, locked]) => make(`warning:${name}`, "warning", label, locked ? "stays on with the typed yes it belongs to" : "shown on drafts", locked)),
    ...ROUTES.map(([name, label]) => make(`route:${name}`, "route", label, "Send a request through this AI")),
    ...listPrompts().map((prompt) => make(`prompt:${prompt.id}`, "prompt", prompt.title, prompt.purpose)),
    ...VIEWS.map(([name, label]) => make(`view:${name}`, "view", label, undefined)),
  ];
}

export interface PluginFile {
  version: 1;
  plugins: Array<{ id: string; kind: PluginKind; origin: PluginOrigin; enabled: boolean; settings: Record<string, string>; locked: boolean }>;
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
    else extra.push(record);
  }
  if (Array.isArray(file.extra)) extra.push(...file.extra);
  const plugins = base.map((plugin) => {
    const item = saved.get(plugin.id);
    if (!item) return plugin;
    // Locked records and every record's identity come from the registry, never from the file.
    return {
      ...plugin,
      enabled: plugin.locked ? true : typeof item.enabled === "boolean" ? item.enabled : true,
      settings: !plugin.locked && isStringMap(item.settings) ? item.settings : {},
    };
  });
  return { plugins, extra, text };
}

export function serializePlugins(plugins: Plugin[], extra: unknown[]): string {
  const file: PluginFile = {
    version: 1,
    plugins: plugins.map((plugin) => ({ id: plugin.id, kind: plugin.kind, origin: plugin.origin, enabled: plugin.enabled, settings: plugin.settings, locked: plugin.locked })),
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
  | { op: "add"; id: string; draft?: string }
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
  add: ["op", "id", "draft"],
  remove: ["op", "id"],
  switch: ["op", "id", "enabled"],
  set: ["op", "id", "key", "value"],
  "add-member": ["op", "profile", "pack", "skill", "relativePath"],
  "remove-member": ["op", "profile", "pack", "skill"],
};

const ID = /^(agent|link-source|warning|route|prompt|view|pack|profile|core):(.+)$/;

export function parseChangeSet(value: unknown): ChangeSet {
  const bad = (reason: string): never => {
    throw new PackdeckError(`not a change set: ${reason}`);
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

// What a change set can name besides the built-in parts.
export interface Library {
  packs: PackRecord[];
  profiles: Profile[];
  // Packs that have a skill in the quarantine folder.
  quarantined: Set<string>;
  // Packs the settings still switch skills of; removing one needs a Restore first.
  switched: Set<string>;
  // Packs the person gave a yes for hooks or tool servers.
  approved: Set<string>;
  draft(id: string): { packId: string; ready: boolean; why?: string } | null;
}

export interface Step {
  op: Operation;
  text: string;
}

export interface Checked {
  ok: boolean;
  steps: Step[];
  refusals: Array<{ n: number; text: string }>;
  // Plugins a removal would leave behind a dependent of, by what holds them.
  dependents: Array<{ id: string; heldBy: string[] }>;
  // False when an applied set could not be undone, with the reason.
  undoable: boolean;
  undoNote?: string;
  // True when the set changes what an agent reads: it switches a profile or changes the members of one that is on.
  // Those changes go through the settings journal, and Undo reverses them there; backups the journal made stay.
  touchesSettings: boolean;
}

const memberKey = (member: ProfileMember) => `${member.packId}\u0000${member.skillName ?? ""}`;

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
  const held = new Set(library.profiles.filter((profile) => profile.on).flatMap((profile) => profile.members.map((member) => member.packId)));
  return [
    ...library.packs.map((pack): Plugin => ({ id: `pack:${pack.id}`, kind: "pack", name: pack.id, origin: packOrigin(pack), enabled: held.has(pack.id), settings: {}, locked: false, detail: `${pack.skills.length} skill${pack.skills.length === 1 ? "" : "s"}` })),
    ...library.profiles.map((profile): Plugin => ({ id: `profile:${profile.name}`, kind: "profile", name: profile.name, origin: "built-in", enabled: profile.on, settings: {}, locked: false, detail: `${profile.members.length} member${profile.members.length === 1 ? "" : "s"}` })),
  ];
}

interface Virtual {
  plugins: Map<string, Plugin>;
  packs: Map<string, { skills: Set<string> | null }>;
  profiles: Map<string, { on: boolean; members: ProfileMember[] }>;
  removedPacks: Set<string>;
}

function virtualWorld(loaded: Plugin[], library: Library): Virtual {
  return {
    plugins: new Map(loaded.map((plugin) => [plugin.id, structuredClone(plugin)])),
    packs: new Map(library.packs.map((pack) => [pack.id, { skills: new Set(pack.skills.map((skill) => skill.name)) }])),
    profiles: new Map(library.profiles.map((profile) => [profile.name, { on: profile.on, members: structuredClone(profile.members) }])),
    removedPacks: new Set(),
  };
}

// Reads every operation against a copy of the list, in order, so a name an earlier operation added is known to a later
// one. Every refusal is collected: one refusal refuses the set, and the person sees them all at once.
export function checkChangeSet(set: ChangeSet, loaded: Plugin[], library: Library): Checked {
  const world = virtualWorld(loaded, library);
  const steps: Step[] = [];
  const refusals: Checked["refusals"] = [];
  const dependents: Checked["dependents"] = [];
  let undoable = true;
  let undoNote: string | undefined;
  let touchesSettings = false;
  const refuse = (n: number, text: string) => refusals.push({ n, text });
  const builtinFor = (id: string) => world.plugins.get(id);
  set.operations.forEach((op, index) => {
    const n = index + 1;
    const note = (text: string) => steps.push({ op, text });
    if (op.op === "add-member" || op.op === "remove-member") {
      const name = profileNameOf(op.profile);
      const profile = name === null ? undefined : world.profiles.get(name);
      if (!profile) return refuse(n, `no profile ${op.profile}; add it earlier in this set`);
      const pack = packIdOf(op.pack);
      if (pack === null || !world.packs.has(pack)) return refuse(n, `no pack ${op.pack}; add it earlier in this set`);
      const skills = world.packs.get(pack)!.skills;
      if (op.skill !== undefined && skills !== null && !skills.has(op.skill)) return refuse(n, `${op.pack} has no skill ${op.skill}`);
      const wanted: ProfileMember = { packId: pack, ...(op.skill === undefined ? {} : { skillName: op.skill }) };
      const at = profile.members.findIndex((member) => memberKey(member) === memberKey(wanted));
      if (profile.on) touchesSettings = true;
      if (op.op === "add-member") {
        const covered = profile.members.some((member) => member.packId === pack && (member.skillName === undefined || member.skillName === op.skill));
        if (covered) return refuse(n, `${op.profile} already holds ${op.pack}${op.skill ? `/${op.skill}` : ""}`);
        profile.members.push({ ...wanted, ...(op.skill !== undefined && "relativePath" in op && op.relativePath !== undefined ? { relativePath: op.relativePath } : {}) });
        return note(`Add ${op.pack}${op.skill ? `/${op.skill}` : ""} to ${op.profile}`);
      }
      if (at < 0) return refuse(n, `${op.profile} does not hold ${op.pack}${op.skill ? `/${op.skill}` : ""}`);
      profile.members.splice(at, 1);
      return note(`Remove ${op.pack}${op.skill ? `/${op.skill}` : ""} from ${op.profile}`);
    }
    const id = op.id;
    if (!ID.test(id)) return refuse(n, `${JSON.stringify(id)} is not an id like kind:name`);
    const kind = ID.exec(id)![1] as PluginKind;
    const known = builtinFor(id);
    if (op.op === "add") {
      if (kind === "profile") {
        const name = profileNameOf(id);
        if (name === null || name.length > 100 || /[\u0000-\u001f]/.test(name)) return refuse(n, `${id} is not a profile name`);
        if (world.profiles.has(name)) return refuse(n, `${id} already exists`);
        if (op.draft !== undefined) return refuse(n, "only a pack takes a draft");
        world.profiles.set(name, { on: false, members: [] });
        return note(`Add profile ${name}`);
      }
      if (kind !== "pack") return refuse(n, `${id}: built-in parts are switched on or off; only a pack or a profile is added`);
      const pack = packIdOf(id);
      if (pack === null) return refuse(n, `${id} is not a pack id`);
      if (world.packs.has(pack)) return refuse(n, `${id} is already in the library`);
      if (op.draft === undefined) return refuse(n, `${id}: a pack comes through a staged import draft; add it with the draft's id`);
      const draft = library.draft(op.draft);
      if (!draft) return refuse(n, `no import draft ${op.draft}; stage the link in AI Studio or with packdeck stage import first`);
      if (draft.packId !== pack) return refuse(n, `draft ${op.draft} holds ${draft.packId}, not ${pack}`);
      if (!draft.ready) return refuse(n, `draft ${op.draft} is not ready to save: ${draft.why ?? "check it and choose its skills first"}`);
      world.packs.set(pack, { skills: null });
      return note(`Add pack ${pack} from draft ${op.draft}`);
    }
    if (op.op === "remove") {
      if (kind === "profile") {
        const name = profileNameOf(id)!;
        const profile = world.profiles.get(name);
        if (!profile) return refuse(n, `no profile ${id}`);
        if (profile.on) return refuse(n, `${id} is on; switch it off first in this set`);
        world.profiles.delete(name);
        return note(`Remove profile ${name}`);
      }
      if (kind !== "pack") return refuse(n, `${id}: ${known?.locked ? "locked" : "a built-in part is switched off, not removed"}`);
      const pack = packIdOf(id)!;
      if (!world.packs.has(pack)) return refuse(n, `no pack ${id}`);
      if (library.switched.has(pack)) return refuse(n, `${id} still has switches in agent settings; use Restore settings first`);
      const holders = [...world.profiles].filter(([, profile]) => profile.members.some((member) => member.packId === pack)).map(([name]) => `profile:${name}`);
      if (holders.length) {
        dependents.push({ id, heldBy: holders });
        return refuse(n, `${id} is held by ${holders.join(", ")}; remove it from them earlier in this set`);
      }
      world.packs.delete(pack);
      world.removedPacks.add(pack);
      if (library.quarantined.has(pack)) {
        undoable = false;
        undoNote = `${id} has quarantined skills: they are put back first, and Undo does not quarantine them again`;
      }
      if (library.approved.has(pack)) undoNote ??= `${id} has a yes for hooks or tool servers: removing it takes the yes back, and Undo does not give it again`;
      return note(`Remove pack ${pack}${library.quarantined.has(pack) ? " (its quarantined skills are put back first)" : ""}`);
    }
    if (op.op === "switch") {
      if (kind === "profile") {
        const name = profileNameOf(id)!;
        const profile = world.profiles.get(name);
        if (!profile) return refuse(n, `no profile ${id}`);
        if (profile.on !== op.enabled) touchesSettings = true;
        profile.on = op.enabled;
        return note(`Switch ${id} ${op.enabled ? "on" : "off"}`);
      }
      if (kind === "pack") return refuse(n, `${id}: a pack is switched through a profile that holds it`);
      if (!known) return refuse(n, `no plugin ${id}`);
      if (known.locked) return refuse(n, `${id} is locked and is never changed by a set`);
      known.enabled = op.enabled;
      return note(`Switch ${id} ${op.enabled ? "on" : "off"}`);
    }
    // set
    if (!known) return refuse(n, `no plugin ${id}`);
    if (known.locked) return refuse(n, `${id} is locked and is never changed by a set`);
    if (kind !== "prompt" || op.key !== "text") return refuse(n, `${id} has no setting ${op.key}${kind === "prompt" ? "; a prompt's setting is text" : ""}`);
    if (op.value === null) {
      known.settings = {};
      return note(`Go back to the built-in text of ${id}`);
    }
    const trouble = promptCopyTrouble(id.slice("prompt:".length), op.value);
    if (trouble) return refuse(n, `${id}: ${trouble}`);
    const built = getPrompt(id.slice("prompt:".length), false).version;
    const previous = Number(known.settings.version);
    known.settings = { text: op.value, version: String(Number.isSafeInteger(previous) ? previous + 1 : built + 1) };
    return note(`Keep your copy of ${id} as version ${known.settings.version}`);
  });
  return { ok: refusals.length === 0, steps, refusals, dependents, undoable, touchesSettings, ...(undoNote ? { undoNote } : {}) };
}

// A copy must still ask for the same data, treat it as data and name the same reply, or a Send built from it would
// ask something the checks never see.
export function promptCopyTrouble(id: string, text: string): string | null {
  const built = getPrompt(id, false);
  const wanted = promptPlaceholders(built.text);
  const given = promptPlaceholders(text);
  if (wanted.join(",") !== given.join(",")) return `keep exactly these {{placeholders}}: ${wanted.join(", ") || "none"}`;
  if (built.text.includes(UNTRUSTED_SENTENCE) && !text.includes(UNTRUSTED_SENTENCE)) return "keep the sentence that tells the AI to treat the data as data";
  return null;
}

// ---- Applying a set ----

// What the engine does for a set. Every method runs inside the write lock the caller holds.
export interface Host {
  profiles(): Profile[];
  createProfile(name: string): void;
  removeProfile(name: string): void;
  insertProfile(profile: Profile, index: number): void;
  addMember(profile: string, member: { packId: string; skillName?: string; relativePath?: string }): void;
  removeMember(profile: string, packId: string, skillName?: string): void;
  setMembers(profile: string, members: ProfileMember[]): void;
  switchProfile(name: string, on: boolean): void;
  restoreQuarantined(packId: string): number;
  removePack(packId: string): void;
  confirmDraft(draftId: string): string;
  packFolder(packId: string): string;
  libraryFolder(): string;
}

type Inverse =
  | { t: "members"; profile: string; before: ProfileMember[]; after: ProfileMember[] }
  | { t: "switch"; profile: string; before: boolean; after: boolean }
  | { t: "profile-added"; profile: string }
  | { t: "profile-removed"; profile: Profile; index: number }
  // approvals is approvals.json as the removal found it, kept only for a pack with no yes of its own: removing a pack
  // rewrites that file, and Undo puts the same bytes back. A pack with a yes never has its yes given again.
  | { t: "pack-removed"; packId: string; copy: string; approvals?: { before: string | null } }
  | { t: "pack-added"; packId: string };

export interface HistoryEntry {
  id: string;
  at: string;
  title?: string;
  summary: string[];
  operations: Operation[];
  plugins: { before: string | null; after: string | null };
  // profiles.json as the set found it and left it, kept only when the set changed a profile.
  profiles?: { before: string | null; after: string | null };
  inverse: Inverse[];
  undoable: boolean;
  undoNote?: string;
  touchesSettings: boolean;
}

interface HistoryFile {
  version: 1;
  keep: number;
  sets: HistoryEntry[];
}

const historyDir = (home: string) => path.join(home, "plugin-history");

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
  if (!file || file.version !== 1 || !Array.isArray(file.sets) || !Number.isSafeInteger(file.keep) || (file.keep as number) < 1) throw new PackdeckError("plugin-history.json is not a history this version reads");
  return file as HistoryFile;
}

function writeHistory(home: string, file: HistoryFile): void {
  const target = path.join(home, HISTORY_FILE);
  // A history with no sets left is the state before the first set: no file.
  if (file.sets.length === 0) fs.rmSync(target, { force: true });
  else atomicWrite(target, JSON.stringify(file, null, 2) + "\n");
}

function restoreText(file: string, text: string | null): void {
  if (text === null) fs.rmSync(file, { force: true });
  else atomicWrite(file, text);
}

function newId(): string {
  return `set-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface Applied {
  id: string;
  steps: string[];
  undoable: boolean;
  undoNote?: string;
}

// The caller holds the write lock and has already read library for the check. The set is checked again here, since
// the library may have changed between the person's look and Apply; a set that fails part way is taken back before the
// failure is thrown, so a failed Apply leaves no file different.
export function applyChangeSet(home: string, host: Host, set: ChangeSet, library: Library, now = new Date()): Applied {
  const loaded = loadPlugins(home);
  const history = readHistory(home);
  const checked = checkChangeSet(set, loaded.plugins, library);
  if (!checked.ok) throw new PackdeckError(`the set is refused and nothing changed: ${checked.refusals.map((item) => `operation ${item.n}: ${item.text}`).join("; ")}`);
  const id = newId();
  const inverse: Inverse[] = [];
  const takeBack = (): string[] => {
    const trouble: string[] = [];
    for (const step of inverse.splice(0).reverse()) {
      try {
        runInverse(home, host, step);
      } catch (error) {
        trouble.push(error instanceof Error ? error.message : String(error));
      }
    }
    return trouble;
  };
  const plugins = loaded.plugins;
  const after = structuredClone(plugins);
  const byId = new Map(after.map((plugin) => [plugin.id, plugin]));
  const pluginsPath = path.join(home, PLUGINS_FILE);
  const profilesPath = path.join(home, "profiles.json");
  const profilesBefore = readText(profilesPath);
  const copies = path.join(historyDir(home), id);
  let wroteList = false;
  try {
    for (const { op } of checked.steps) {
      if (op.op === "add-member") {
        const name = profileNameOf(op.profile)!;
        const before = structuredClone(host.profiles().find((profile) => profile.name === name)!.members);
        host.addMember(name, { packId: packIdOf(op.pack)!, ...(op.skill === undefined ? {} : { skillName: op.skill }), ...(op.relativePath === undefined ? {} : { relativePath: op.relativePath }) });
        inverse.push({ t: "members", profile: name, before, after: structuredClone(host.profiles().find((profile) => profile.name === name)!.members) });
      } else if (op.op === "remove-member") {
        const name = profileNameOf(op.profile)!;
        const before = structuredClone(host.profiles().find((profile) => profile.name === name)!.members);
        host.removeMember(name, packIdOf(op.pack)!, op.skill);
        inverse.push({ t: "members", profile: name, before, after: structuredClone(host.profiles().find((profile) => profile.name === name)!.members) });
      } else if (op.op === "add" && op.id.startsWith("profile:")) {
        const name = profileNameOf(op.id)!;
        host.createProfile(name);
        inverse.push({ t: "profile-added", profile: name });
      } else if (op.op === "add") {
        const packId = host.confirmDraft(op.draft!);
        inverse.push({ t: "pack-added", packId });
      } else if (op.op === "remove" && op.id.startsWith("profile:")) {
        const name = profileNameOf(op.id)!;
        const profiles = host.profiles();
        const index = profiles.findIndex((profile) => profile.name === name);
        const profile = structuredClone(profiles[index]);
        host.removeProfile(name);
        inverse.push({ t: "profile-removed", profile, index });
      } else if (op.op === "remove") {
        const packId = packIdOf(op.id)!;
        host.restoreQuarantined(packId);
        const copy = path.join(copies, encodePackId(packId));
        fs.mkdirSync(copies, { recursive: true });
        fs.cpSync(host.packFolder(packId), copy, { recursive: true, verbatimSymlinks: true });
        const approvalsBefore = readText(path.join(home, "approvals.json"));
        host.removePack(packId);
        inverse.push({ t: "pack-removed", packId, copy, ...(library.approved.has(packId) ? {} : { approvals: { before: approvalsBefore } }) });
      } else if (op.op === "switch" && op.id.startsWith("profile:")) {
        const name = profileNameOf(op.id)!;
        const before = host.profiles().find((profile) => profile.name === name)!.on;
        // A profile already in the state asked for needs no write, so Undo has nothing to put back.
        if (before === op.enabled) continue;
        host.switchProfile(name, op.enabled);
        inverse.push({ t: "switch", profile: name, before, after: op.enabled });
      } else if (op.op === "switch") {
        byId.get(op.id)!.enabled = op.enabled;
      } else if (op.op === "set") {
        const target = byId.get(op.id)!;
        if (op.value === null) target.settings = {};
        else {
          const previous = Number(target.settings.version);
          target.settings = { text: op.value, version: String(Number.isSafeInteger(previous) ? previous + 1 : getPrompt(op.id.slice("prompt:".length), false).version + 1) };
        }
      }
    }
    const text = serializePlugins(after, loaded.extra);
    const changedList = text !== (loaded.text ?? serializePlugins(plugins, loaded.extra));
    // A set that changes no plugin record leaves plugins.json as it was, so a file Packdeck never wrote stays absent.
    if (changedList) {
      atomicWrite(pluginsPath, text);
      wroteList = true;
    }
    const entry: HistoryEntry = {
      id,
      at: now.toISOString(),
      ...(set.title ? { title: set.title } : {}),
      summary: checked.steps.map((step) => step.text),
      operations: set.operations,
      plugins: { before: loaded.text, after: changedList ? text : loaded.text },
      ...(inverse.length ? { profiles: { before: profilesBefore, after: readText(profilesPath) } } : {}),
      inverse,
      undoable: checked.undoable,
      touchesSettings: checked.touchesSettings,
      ...(checked.undoNote ? { undoNote: checked.undoNote } : {}),
    };
    const sets = [...history.sets, entry];
    const dropped = sets.length > history.keep ? sets.splice(0, sets.length - history.keep) : [];
    writeHistory(home, { ...history, sets });
    for (const old of dropped) fs.rmSync(path.join(historyDir(home), old.id), { recursive: true, force: true });
    return { id, steps: entry.summary, undoable: entry.undoable, ...(entry.undoNote ? { undoNote: entry.undoNote } : {}) };
  } catch (error) {
    const touchedProfiles = inverse.length > 0;
    const trouble = takeBack();
    if (wroteList) {
      try {
        restoreText(pluginsPath, loaded.text);
      } catch (restore) {
        trouble.push(restore instanceof Error ? restore.message : String(restore));
      }
    }
    if (touchedProfiles) {
      try {
        restoreText(profilesPath, profilesBefore);
      } catch (restore) {
        trouble.push(restore instanceof Error ? restore.message : String(restore));
      }
    }
    fs.rmSync(copies, { recursive: true, force: true });
    if (error instanceof Error && trouble.length) error.message += `; taking the set back also failed: ${trouble.join("; ")}`;
    throw error;
  }
}

function runInverse(home: string, host: Host, step: Inverse): void {
  switch (step.t) {
    case "members":
      host.setMembers(step.profile, step.before);
      break;
    case "switch":
      host.switchProfile(step.profile, step.before);
      break;
    case "profile-added":
      host.removeProfile(step.profile);
      break;
    case "profile-removed":
      host.insertProfile(step.profile, step.index);
      break;
    case "pack-added":
      host.removePack(step.packId);
      break;
    case "pack-removed": {
      const target = path.join(host.libraryFolder(), path.basename(step.copy));
      fs.cpSync(step.copy, target, { recursive: true, verbatimSymlinks: true });
      if (step.approvals) restoreText(path.join(home, "approvals.json"), step.approvals.before);
      break;
    }
  }
}

// Whether the newest set can be taken back now, and why not.
function undoTrouble(home: string, entry: HistoryEntry): string | null {
  if (!entry.undoable) return entry.undoNote ?? "this set cannot be undone";
  const current = readText(path.join(home, PLUGINS_FILE));
  if (current !== entry.plugins.after) return "plugins.json changed after this set; Undo would overwrite that change";
  if (entry.profiles && readText(path.join(home, "profiles.json")) !== entry.profiles.after) return "the profiles changed after this set; Undo would overwrite that change";
  // The profiles file is compared as a whole above, so no profile changed after the set; what is left is the saved copies.
  for (const step of entry.inverse) if (step.t === "pack-removed" && !fs.existsSync(step.copy)) return `the saved copy of ${step.packId} is gone`;
  return null;
}

export function undoNewest(home: string, host: Host): { id: string; steps: string[] } {
  const history = readHistory(home);
  const entry = history.sets.at(-1);
  if (!entry) throw new PackdeckError("there is no set to undo");
  const trouble = undoTrouble(home, entry);
  if (trouble) throw new PackdeckError(`Undo is refused and nothing changed: ${trouble}`);
  for (const step of [...entry.inverse].reverse()) runInverse(home, host, step);
  if (entry.profiles) restoreText(path.join(home, "profiles.json"), entry.profiles.before);
  restoreText(path.join(home, PLUGINS_FILE), entry.plugins.before);
  writeHistory(home, { ...history, sets: history.sets.slice(0, -1) });
  fs.rmSync(path.join(historyDir(home), entry.id), { recursive: true, force: true });
  return { id: entry.id, steps: entry.summary };
}

export function describeHistory(home: string): { keep: number; sets: Array<Pick<HistoryEntry, "id" | "at" | "title" | "summary" | "undoable" | "undoNote" | "touchesSettings">> } {
  const history = readHistory(home);
  return { keep: history.keep, sets: history.sets.map(({ id, at, title, summary, undoable, undoNote, touchesSettings }) => ({ id, at, ...(title ? { title } : {}), summary, undoable, touchesSettings: touchesSettings === true, ...(undoNote ? { undoNote } : {}) })).reverse() };
}

// How a plugin shows in lists: packs and profiles from the library, everything else from plugins.json.
export function listAll(home: string, library: Library): Plugin[] {
  return [...loadPlugins(home).plugins, ...libraryPlugins(library)];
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
export function mutedReport<T>(value: T, off: Set<string>): T {
  if (value === null || typeof value !== "object" || off.size === 0) return value;
  const record = value as Record<string, unknown>;
  const withChecks = record.checks !== undefined && typeof record.checks === "object" && record.checks !== null ? { ...record, checks: mutedReport(record.checks, off) } : record;
  if (!Array.isArray(withChecks.findings)) return withChecks as T;
  const findings = withChecks.findings as Array<{ rule?: unknown; severity?: unknown }>;
  const hidden = findings.filter((finding) => finding.severity === "warning" && typeof finding.rule === "string" && off.has(`warning:${finding.rule}`));
  if (hidden.length === 0) return withChecks as T;
  return { ...withChecks, findings: findings.filter((finding) => !hidden.includes(finding)), warnings: typeof withChecks.warnings === "number" ? withChecks.warnings - hidden.length : withChecks.warnings, muted: hidden.length } as T;
}
