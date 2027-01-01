import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HARNESSES, loadsSkillAt } from "./harness-registry.ts";
import { blockedSettingsAgents } from "./harnesses.ts";
import { isBlankJson, jsonObjectEntries, stripLeadingBom } from "./json-edit.ts";
import { pluginSlug, readBoundedFile, skillLinkName, skillRootMeta } from "./paths.ts";
import { DISK, type FolderView } from "./returned-skills.ts";
import { linkedInsideDetail, linkedParentDetail, unopenedInsideDetail, unreadableDetail } from "./skills.ts";
import { loadQuarantine, PackdeckError, readingLibrary, readSwitches, settingsRead, settingsText, unreadInLibrary, unreadSetting } from "./store.ts";
import { CodexSkillConfigError, readCodexOmitSkillDescriptions, skillsConfigValue, tomlStringArrayItems, tomlTableHeaders } from "./toml-edit.ts";
import type {
  HarnessId,
  HarnessSkillState,
  Homes,
  QuarantineEntry,
  SkillRecord,
  SkillSwitch,
} from "./types.ts";

export interface InstalledSkillView extends SkillRecord {
  key: string;
  rootId: string;
  relativePath: string;
  folderName: string;
  harnesses: HarnessId[];
  states: HarnessSkillState[];
  quarantined: boolean;
  linkedBy?: string[];
  hasNested?: boolean;
}

// The text of an agent's settings file, empty when there is none.
export type SettingsReader = (file: string) => string;

const HARNESS_DISPLAY = new Map(HARNESSES.map((spec) => [spec.id, spec.short]));

export function skillKey(packId: string, relativePath: string): string {
  return `${packId}:${relativePath}`;
}

export function activeLinkTargets(skills: SkillRecord[]): Map<string, string[]> {
  const targets = new Map<string, string[]>();
  for (const skill of skills) {
    if (!skill.isSymlink || !skill.symlinkTarget) continue;
    const norm = normalizePath(skill.symlinkTarget);
    const list = targets.get(norm) ?? [];
    list.push(`${skill.packId}:${skill.relativePath ?? skill.name}`);
    targets.set(norm, list);
  }
  return targets;
}

// Whether other's folder lies in skill's own, by their paths. A path can lead through a link, so where the scan of their
// skills folder found only links from skill to others, it goes by that.
export function liesInside(skill: SkillRecord, other: SkillRecord): boolean {
  if (skill.linksToSkill !== undefined && other.rootId === skill.rootId) return false;
  const outer = normalizePath(skill.directory), inner = normalizePath(other.directory);
  return inner !== outer && inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
}

export function nestedSkillParents(skills: SkillRecord[]): Set<string> {
  const parents = new Set<string>();
  const normalized = skills.map((skill) => ({
    skill,
    rel: skill.relativePath ?? path.basename(skill.directory),
    dir: normalizePath(skill.directory),
  }));
  const directories = normalized.map(({ dir }) => dir).sort();
  for (const parent of normalized) {
    if (parent.rel === "." || parent.skill.holdsSkill) {
      parents.add(skillKey(parent.skill.packId, parent.rel));
      continue;
    }
    if (parent.skill.isSymlink) continue;
    const prefix = parent.dir.endsWith(path.sep) ? parent.dir : parent.dir + path.sep;
    // Search for "a/" itself. Siblings like "a-b" can sort between "a" and its first child.
    // A filesystem root already ends in the separator, so skip equal directories there too.
    let low = 0, high = directories.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (directories[mid] < prefix || directories[mid] === parent.dir) low = mid + 1;
      else high = mid;
    }
    if (directories[low]?.startsWith(prefix) && (parent.skill.linksToSkill === undefined || skills.some((other) => liesInside(parent.skill, other)))) {
      parents.add(skillKey(parent.skill.packId, parent.rel));
    }
  }
  return parents;
}

// absent names agents whose folder Packdeck did not find: a skill lists, and can be switched for, only the agents found.
// A switch supplies pending settings so inventory reflects the switch; the audits bound reads of the current Codex config.
export function buildInstalledInventory(homes: Homes, home: string, skills: SkillRecord[], absent: ReadonlySet<HarnessId> = new Set(), read: SettingsReader = readIf, folders: FolderView = DISK): InstalledSkillView[] {
  const blocked = blockedSettingsAgents(homes);
  const paused = new Set([...(homes.inactiveAgents ?? []), ...blocked]);
  const unavailable = new Set([...absent, ...blocked]);
  const claudeOverrides = paused.has("claude") ? {} : readClaudeOverrides(path.join(homes.claude, "settings.json"), read);
  const codexText = paused.has("codex") ? "" : read(path.join(homes.codex, "config.toml"));
  const geminiExcludes = antigravityExcludes(homes, read);
  const grokDisabled = paused.has("grok") ? { disabled: new Set<string>(), ignored: new Set<string>() } : readGrokDisabled(path.join(homes.grok, "config.toml"), read);
  const codexHasArrayTables = codexText.includes("[[");
  const piExcluded = readPiExcluded(homes.pi && !paused.has("pi") ? path.join(homes.pi, "settings.json") : "", read);
  const unknown = new Set(HARNESSES.flatMap(({ id, settings }) => {
    const dir = settings && homes[settings.home];
    return settings && dir && unreadInLibrary(path.join(dir, settings.file)) ? [id] : [];
  }));
  const { switches } = readSwitches(home);
  const quarantine = loadQuarantine(home);
  const quarantineByKey = new Map(quarantine.map((entry) => [skillKey(entry.packId, entry.relativePath), entry]));
  const linkTargets = activeLinkTargets(skills);
  const nestedParents = nestedSkillParents(skills);
  const rootById = new Map(homes.skillRoots.map((r) => [r.id, r]));

  const views = skills.map((skill): InstalledSkillView => {
    const rel = skill.relativePath ?? path.basename(skill.directory);
    const meta = skillRootMeta(skill);
    const root = rootById.get(meta.rootId);
    const harnesses = (root?.harnesses ?? meta.harnesses).filter((id) => !unavailable.has(id) && loadsSkillAt(id, meta.rootId, rel));
    const configHarnesses = (root?.configHarnesses ?? meta.configHarnesses).filter((id) => !unavailable.has(id));
    const folderName = skill.folderName ?? path.basename(skill.directory);
    const key = skillKey(skill.packId, rel);
    const quarantinedEntry = quarantineByKey.get(key);
    const linkedBy = !skill.isSymlink ? linkTargets.get(normalizePath(skill.directory)) : undefined;
    const hasNested = nestedParents.has(key);

    const states = harnesses.map((harness) =>
      evaluateHarnessState({
        settingsUnknown: unknown.has(harness),
        harness,
        harnesses,
        names: homes.agentNames ?? HARNESS_DISPLAY,
        usesConfig: configHarnesses.includes(harness),
        skill,
        relativePath: rel,
        folderName,
        quarantinedEntry,
        linkedBy,
        hasNested,
        claudeOverrides,
        codexText,
        codexHasArrayTables,
        folders,
        geminiExcludes,
        grokDisabled,
        piExcluded,
        switches,
      }),
    );

    return {
      ...skill,
      key,
      rootId: meta.rootId,
      relativePath: rel,
      folderName,
      harnesses,
      states,
      quarantined: Boolean(quarantinedEntry),
      ...(linkedBy?.length ? { linkedBy } : {}),
      ...(hasNested ? { hasNested: true } : {}),
    };
  });
  markOnElsewhere(views, homes);
  return views;
}

// Built-in skills can also be read-only, but that does not make their load state unknown.
export const unknownSetting = (state: HarnessSkillState) => state.mode === "config" && state.status === "read-only";

// Moving one copy away switches a skill off only for an agent that has no other copy left to load, so an agent that still
// reads one in another folder is shown as having the skill on. Putting the moved copy back stays possible.
function markOnElsewhere(views: InstalledSkillView[], homes: Homes): void {
  if (!views.some((view) => view.quarantined)) return;
  const left = new Map<string, InstalledSkillView[]>();
  for (const view of views) {
    if (view.quarantined) continue;
    const name = view.name.toLowerCase();
    left.set(name, [...(left.get(name) ?? []), view]);
  }
  for (const view of views) {
    if (!view.quarantined) continue;
    const others = left.get(view.name.toLowerCase()) ?? [];
    view.states = view.states.map((state) => {
      const copy = others.find((other) => other.states.some((s) => s.harness === state.harness && !s.status.startsWith("off-") && !unknownSetting(s)));
      if (!copy) return state;
      const where = shownRoot(copy.rootId, homes);
      return {
        ...state,
        status: "on-elsewhere",
        detail: `Still loads the copy in ${where}; this one is moved away${view.harnesses.length > 1 ? " (shared folder)" : ""}`,
      };
    });
  }
}

function shownRoot(rootId: string, homes: Homes): string {
  const root = homes.skillRoots.find((item) => item.id === rootId)?.path;
  if (!root) return rootId;
  const relative = path.relative(homes.userHome ?? os.homedir(), root);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? `~/${relative.split(path.sep).join("/")}` : root;
}

function evaluateHarnessState(ctx: {
  settingsUnknown: boolean;
  harness: HarnessId;
  harnesses: HarnessId[];
  names: Map<HarnessId, string>;
  usesConfig: boolean;
  skill: SkillRecord;
  relativePath: string;
  folderName: string;
  quarantinedEntry: QuarantineEntry | undefined;
  linkedBy: string[] | undefined;
  hasNested: boolean;
  claudeOverrides: Record<string, unknown>;
  codexText: string;
  codexHasArrayTables: boolean;
  folders: FolderView;
  geminiExcludes: string[];
  grokDisabled: { disabled: Set<string>; ignored: Set<string> };
  piExcluded: Set<string>;
  switches: SkillSwitch[];
}): HarnessSkillState {
  const { harness, harnesses, usesConfig, skill, relativePath, folderName, quarantinedEntry, linkedBy, hasNested } = ctx;
  if (quarantinedEntry) {
    return {
      harness,
      status: "quarantined",
      detail: harnesses.length > 1 ? "Disabled via Packdeck quarantine (shared folder)" : "Disabled via Packdeck quarantine",
      canToggle: true,
      mode: "quarantine",
    };
  }

  // Several agents switch a skill by the name in its SKILL.md, which is only remembered or guessed here.
  if (skill.unreadable) return { harness, status: "read-only", detail: unreadableDetail(skill), canToggle: false };

  if (usesConfig && ctx.settingsUnknown) {
    return { harness, status: "read-only", mode: "config", canToggle: false, detail: "Packdeck could not read this agent’s settings." };
  }

  const hasPackdeckSwitch = (targetHarness: HarnessId) =>
    ctx.switches.some(
      (item) =>
        item.packId === skill.packId &&
        item.name === skill.name &&
        !item.enabled &&
        (!item.relativePath || item.relativePath === relativePath) &&
        (!item.harness || item.harness === targetHarness),
    );

  if (harness === "claude" && usesConfig) {
    const raw = ctx.claudeOverrides[skill.name];
    if (raw === "off") {
      return {
        harness,
        status: hasPackdeckSwitch("claude") ? "off-packdeck" : "off-external",
        detail: hasPackdeckSwitch("claude") ? "Disabled in Claude settings.json" : "Disabled externally in Claude settings.json",
        canToggle: true,
        mode: "config",
      };
    }
    if (raw === "name-only" || raw === "user-invocable-only") {
      return {
        harness,
        status: "custom-external",
        detail: `Claude skillOverrides: ${raw}`,
        canToggle: true,
        mode: "config",
      };
    }
    return { harness, status: "on", canToggle: true, mode: "config" };
  }

  if (harness === "codex" && usesConfig) {
    let codexVal = "absent";
    try {
      const skillMd = path.join(skill.directory, "SKILL.md");
      const candidates = [skillMd];
      // Resolving a real path costs a filesystem walk. Only an entry in an array table can name one.
      if (ctx.codexHasArrayTables) {
        try {
          const real = ctx.folders.real(skillMd);
          if (real !== skillMd) candidates.push(real);
        } catch {
          // A link into a folder that is closed now is followed as it was last recorded.
          if (skill.symlinkTarget) candidates.push(path.join(skill.symlinkTarget, "SKILL.md"));
        }
      }
      for (const candidate of candidates) {
        const v = skillsConfigValue(ctx.codexText, candidate);
        if (v !== "absent") {
          codexVal = v;
          break;
        }
      }
    } catch (error) {
      const detail = error instanceof CodexSkillConfigError ? error.message : "the Codex skill setting could not be checked";
      return { harness, status: "read-only", detail, canToggle: false, ...(readingLibrary() ? { mode: "config" } : {}) };
    }
    if (codexVal === "false") {
      return {
        harness,
        status: hasPackdeckSwitch("codex") ? "off-packdeck" : "off-external",
        detail: hasPackdeckSwitch("codex") ? "Disabled in Codex config.toml" : "Disabled externally in Codex config.toml",
        canToggle: true,
        mode: "config",
      };
    }
    return { harness, status: "on", canToggle: true, mode: "config" };
  }

  if (harness === "antigravity" && usesConfig) {
    const exactMatch = ctx.geminiExcludes.find((pattern) => isExactExcludeMatch(pattern, folderName));
    if (exactMatch) {
      return {
        harness,
        status: hasPackdeckSwitch("antigravity") ? "off-packdeck" : "off-external",
        detail: hasPackdeckSwitch("antigravity") ? "Excluded in Antigravity skills.json" : "Excluded externally in Antigravity skills.json",
        canToggle: true,
        mode: "config",
      };
    }
    return { harness, status: "on", canToggle: true, mode: "config" };
  }

  if (harness === "grok") {
    // The switch writes and removes the skill's name in [skills].disabled, so only that spelling is offered as a switch;
    // a folder-name match, a folder spelling beside the name, or a skill also listed in ignore, is shown off and left to
    // the person.
    const named = (set: Set<string>) => set.has(skill.name) || set.has(folderName);
    const inName = ctx.grokDisabled.disabled.has(skill.name);
    if (inName && (folderName === skill.name || !ctx.grokDisabled.disabled.has(folderName)) && !named(ctx.grokDisabled.ignored) && usesConfig) {
      const ours = hasPackdeckSwitch("grok");
      return {
        harness,
        status: ours ? "off-packdeck" : "off-external",
        detail: ours ? "Disabled in ~/.grok/config.toml" : "Disabled externally in ~/.grok/config.toml",
        canToggle: true,
        mode: "config",
      };
    }
    if (named(ctx.grokDisabled.ignored) || named(ctx.grokDisabled.disabled)) {
      return { harness, status: "off-external", detail: "Disabled in ~/.grok/config.toml", canToggle: false };
    }
    if (usesConfig) return { harness, status: "on", canToggle: true, mode: "config" };
  }

  if (harness === "pi" && usesConfig) {
    if (ctx.piExcluded.has(normalizePath(skill.directory))) {
      const ours = hasPackdeckSwitch("pi");
      return {
        harness,
        status: ours ? "off-packdeck" : "off-external",
        detail: ours ? "Excluded in Pi settings.json" : "Excluded externally in Pi settings.json",
        canToggle: true,
        mode: "config",
      };
    }
    return { harness, status: "on", canToggle: true, mode: "config" };
  }

  return quarantineState(harness, harnesses, skill, linkedBy, hasNested, ctx.names);
}

function quarantineState(
  harness: HarnessId,
  harnesses: HarnessId[],
  skill: SkillRecord,
  linkedBy: string[] | undefined,
  hasNested: boolean,
  names: Map<HarnessId, string>,
): HarnessSkillState {
  if (skill.system) {
    return {
      harness,
      status: "read-only",
      detail: "Built-in system skill cannot be quarantined",
      canToggle: false,
    };
  }
  // Every lock below keeps the folder where it is, so the agent loads the skill and it is on, though no switch moves it.
  // Said before the other reasons, because switching a skill off anyway cannot get past a linked folder.
  const linkedParent = linkedParentDetail(skill);
  if (linkedParent) return { harness, status: "on", detail: linkedParent, canToggle: false };
  // Said before the reasons below, because what the closed folder holds is not known.
  const held = unopenedInsideDetail(skill);
  if (held) return { harness, status: "on", detail: held, canToggle: false };
  if (linkedBy?.length) {
    return {
      harness,
      status: "on",
      detail: `Targeted by linked skill (${linkedBy[0]})`,
      canToggle: false,
    };
  }
  if (hasNested) {
    return {
      harness,
      status: "on",
      detail: "Contains nested skills; cannot quarantine",
      canToggle: false,
    };
  }
  const others = harnesses.filter((h) => h !== harness).map((h) => names.get(h) ?? h);
  const linked = linkedInsideDetail(skill);
  if (linked) {
    return {
      harness,
      status: "on",
      detail: linked,
      canToggle: false,
      mode: "quarantine",
      offAnyway: `Switching ${skill.name} off anyway moves its folder until you switch it on again. Until then, links in that folder and links that lead through it may not work, and agents do not load a skill they find only that way.${others.length ? ` It goes off for every agent that reads the folder: ${harnesses.map((h) => names.get(h) ?? h).join(", ")}.` : ""}`,
    };
  }
  const detail = others.length > 0
    ? `Moves shared folder; also turns off ${others.join(", ")}`
    : "Uses safe quarantine";
  return {
    harness,
    status: "on",
    detail,
    canToggle: true,
    mode: "quarantine",
  };
}

const CODEX_CONFIG_MAX_BYTES = 1024 * 1024;

// Codex cuts a longer description in its skill list.
export const CODEX_DESCRIPTION_CHARS = 1024;

export const CODEX_OMITS_DESCRIPTIONS = "names and locations only (Codex omits descriptions unless [features] omit_skill_descriptions = false in config.toml)";

// Only the path length counts. Packdeck publishes every Codex plugin version as 0.0.0-h and twelve hex digits.
const CODEX_PLUGIN_VERSION = "0.0.0-h000000000000";

// Where Codex lists a profile's skill: in its own copy of the profile's plugin, not in the library. Every switch publishes
// each profile, on or off; one not published yet is taken to share its copies with the other agents. A command's folder is
// known from its record or its preview, so it is given.
export function codexPluginSkillFile(
  homes: Pick<Homes, "codex">,
  home: string,
  profileName: string,
  skillName: string,
  commandFolder?: string,
): string {
  const slug = pluginSlug(profileName);
  const skill = path.join(skillLinkName(skillName), "SKILL.md");
  const scoped = () => fs.existsSync(path.join(home, "generated", "marketplace", "plugins", slug, "codex-skills", skill));
  return path.join(homes.codex, "plugins", "cache", "packdeck", slug, CODEX_PLUGIN_VERSION, commandFolder ?? (scoped() ? "codex-skills" : "skills"), skill);
}

// What Codex calls a profile's skill, both in the list it gives its model and after a typed $.
export function codexPluginSkillName(profileName: string, skillName: string): string {
  return `${pluginSlug(profileName)}:${skillName}`;
}

export interface CodexSkillDescriptionSetting {
  // Codex 0.176.0+ omits skill descriptions from the model's initial list by default, showing only names and
  // locations unless [features] omit_skill_descriptions = false is set in config.toml.
  showDescriptions: boolean;
  // Present when config.toml exists but could not be read or parsed cleanly; path is kept separate so callers do not
  // print it twice.
  warning?: { path: string; message: string };
}

export function codexShowsSkillDescriptions(text: string): boolean {
  return readCodexOmitSkillDescriptions(text) === false;
}

// The loadout has already named a config.toml it could not read or parse, so each read after it goes on without stopping.
export function auditSettingsReader(homes: Homes): SettingsReader {
  const codexConfig = path.join(homes.codex, "config.toml");
  return (file) => {
    if (file !== codexConfig) return readIf(file);
    try {
      const text = decodeCodexConfig(readBoundedFile(file, CODEX_CONFIG_MAX_BYTES));
      // Takeover discovery needs decodable headers, but a malformed value elsewhere need not hide a skill switch.
      for (const _ of tomlTableHeaders(text)) {}
      return text;
    } catch {
      return "";
    }
  };
}

function decodeCodexConfig(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export function readCodexSkillDescriptions(codexHome: string): CodexSkillDescriptionSetting {
  const file = path.join(codexHome, "config.toml");
  const fail = (message: string): CodexSkillDescriptionSetting => ({ showDescriptions: false, warning: { path: file, message } });
  let bytes: Buffer;
  try {
    bytes = readBoundedFile(file, CODEX_CONFIG_MAX_BYTES);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { showDescriptions: false };
    return fail(`Could not read config.toml: ${code ?? (error instanceof Error ? error.message : String(error))}`);
  }
  let text: string;
  try {
    text = decodeCodexConfig(bytes);
  } catch {
    return fail("Could not read config.toml: not valid UTF-8");
  }
  try {
    return { showDescriptions: codexShowsSkillDescriptions(text) };
  } catch (error) {
    return fail(`Could not parse config.toml: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function readJsonSettings(file: string, read: SettingsReader = readIf, onUnread?: (message: string) => void): Record<string, unknown> {
  let text: string;
  try {
    text = read(file);
  } catch (error) {
    if (!onUnread) throw error;
    onUnread(error instanceof PackdeckError ? error.message : unreadSetting(file, error));
    return {};
  }
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
    return parsed;
  } catch (error) {
    const message = unreadSetting(file, error);
    onUnread?.(message);
    return {};
  }
}

interface AntigravityRepeatedKeys {
  fields: Set<string>;
  pluginIds: Set<string>;
  enabledIn: Set<string>;
}

// agy 1.6.6 accepts one leading UTF-8 byte order mark in config.json, but not comments or trailing commas.
export function parseAntigravityConfig(raw: string): { settings: Record<string, unknown>; repeated?: AntigravityRepeatedKeys } | null {
  const { body: text } = stripLeadingBom(raw, true);
  const settings = JSON.parse(text);
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;
  return { settings, repeated: antigravityRepeatedKeys(text) };
}

// Compare the decoded keys in the original text: JSON.parse keeps only the last occurrence, including differently
// escaped spellings. Even a plugin without a folder can cause agy to ignore all plugin settings.
function antigravityRepeatedKeys(text: string): AntigravityRepeatedKeys | undefined {
  const fields = new Set<string>();
  const pluginIds = new Set<string>();
  const enabledIn = new Set<string>();
  const seen = new Set<string>();
  for (const { key, span } of jsonObjectEntries(text)) {
    if (key !== "plugins" && key !== "userSettings") continue;
    if (seen.has(key)) fields.add(key);
    seen.add(key);
    if (text[span.valueStart] !== "{") continue;
    const nested = jsonObjectEntries(text, { open: span.valueStart, close: span.valueEnd - 1 });
    if (key === "userSettings") {
      let preset = false;
      for (const { key: field } of nested) {
        if (field !== "permissionPreset") continue;
        if (preset) fields.add("userSettings.permissionPreset");
        preset = true;
      }
      continue;
    }
    const seenIds = new Set<string>();
    for (const { key: id, span: entrySpan } of nested) {
      if (seenIds.has(id)) pluginIds.add(id);
      seenIds.add(id);
      if (text[entrySpan.valueStart] !== "{") continue;
      let seenEnabled = false;
      for (const { key: field } of jsonObjectEntries(text, { open: entrySpan.valueStart, close: entrySpan.valueEnd - 1 })) {
        if (field !== "enabled") continue;
        if (seenEnabled) enabledIn.add(id);
        seenEnabled = true;
      }
    }
  }
  if (fields.size || pluginIds.size || enabledIn.size) return { fields, pluginIds, enabledIn };
}

// The duplicate and hook scans need only the effective settings, not the invalid entries the plugin list explains.
export function readAntigravitySettings(file: string, read: SettingsReader = readIf): Record<string, unknown> {
  const text = read(file);
  if (isBlankJson(text, true)) return {};
  try {
    const parsed = parseAntigravityConfig(text);
    if (!parsed) throw new Error("expected a JSON object");
    return parsed.repeated ? {} : parsed.settings;
  } catch (error) {
    unreadSetting(file, error);
    return {};
  }
}

export function readClaudeOverrides(file: string, read: SettingsReader = readIf): Record<string, unknown> {
  const { skillOverrides } = readJsonSettings(file, read);
  return skillOverrides && typeof skillOverrides === "object" ? skillOverrides as Record<string, unknown> : {};
}

// The entries of Antigravity's own list of excluded skills. Each names a skill folder, wherever that folder is.
export function antigravityExcludes(homes: Homes, read: SettingsReader = readIf, onUnread?: (message: string) => void): string[] {
  if (homes.inactiveAgents?.includes("antigravity") || blockedSettingsAgents(homes).has("antigravity")) return [];
  const { exclude } = readJsonSettings(path.join(homes.gemini, "skills.json"), read, onUnread);
  return Array.isArray(exclude) ? exclude.filter((item): item is string => typeof item === "string") : [];
}

// The plugin entries of Antigravity's config.json whose value it refuses. agy 1.6.4 takes only an object whose enabled is
// true, false, null or absent. A single other value, even for a plugin with no folder, makes it ignore every entry in the
// file, so each plugin then loads or not by its own manifest.
export function antigravityRefusedEntries(plugins: unknown): string[] {
  const isObject = (value: unknown): value is { enabled?: unknown } => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(plugins)) return [];
  return Object.entries(plugins)
    .filter(([, entry]) => !isObject(entry) || (entry.enabled != null && typeof entry.enabled !== "boolean"))
    .map(([id]) => id);
}

// The entries and keys to correct before agy uses the plugin settings in config.json again. JSON.parse keeps only the
// last of repeated plugins sections, but Packdeck writes to the first, so check every section for refused entries.
export function antigravityConfigFaults(text: string): { refused: string[]; repeated?: AntigravityRepeatedKeys } {
  const { body: source } = stripLeadingBom(text, true);
  const refused = new Set<string>();
  for (const { key, span } of jsonObjectEntries(source)) {
    if (key !== "plugins") continue;
    for (const id of antigravityRefusedEntries(JSON.parse(source.slice(span.valueStart, span.valueEnd)))) refused.add(id);
  }
  return { refused: [...refused], repeated: antigravityRepeatedKeys(source) };
}

// The file can hold any text as a plugin ID, so each caller escapes and shortens it for where it is shown.
export function antigravityRepeatedKeyLabels({ fields, pluginIds, enabledIn }: AntigravityRepeatedKeys, quote: (id: string) => string): string[] {
  return [
    ...Array.from(fields, (key) => `"${key}"`),
    ...Array.from(pluginIds, quote),
    ...Array.from(enabledIn).filter((id) => !pluginIds.has(id)).map((id) => `"enabled" in ${quote(id)}`),
  ];
}

// Grok Build's own list goes by a skill's name and Antigravity's by its folder's name, whoever brings the skill, so they
// also hold off the copy a profile's plugin gives the agent. That copy's folder has the skill's name.
export function profileCopiesHeldOff(homes: Homes): (harness: HarnessId, name: string) => boolean {
  const excludes = antigravityExcludes(homes);
  const { disabled, ignored } = homes.inactiveAgents?.includes("grok") || blockedSettingsAgents(homes).has("grok")
    ? { disabled: new Set<string>(), ignored: new Set<string>() } : readGrokDisabled(path.join(homes.grok, "config.toml"), readIf);
  return (harness, name) => harness === "grok" ? disabled.has(name) || ignored.has(name)
    : harness === "antigravity" && excludes.some((entry) => isExactExcludeMatch(entry, skillLinkName(name)));
}

export function readGrokDisabled(file: string, read: SettingsReader = readIf): { disabled: Set<string>; ignored: Set<string> } {
  const text = read(file);
  return settingsRead(file, () => {
    const out = { disabled: new Set<string>(), ignored: new Set<string>() };
    if (!text.trim()) return out;
    for (const [key, set] of [["disabled", out.disabled], ["ignore", out.ignored]] as const) {
      for (const { value } of tomlStringArrayItems(text, "skills", key)) set.add(value);
    }
    return out;
  }, () => ({ disabled: new Set<string>(), ignored: new Set<string>() }));
}

// Pi's settings.json skills list switches a skill off with a "-<folder>" entry.
function readPiExcluded(file: string, read: SettingsReader): Set<string> {
  const skills = file ? readJsonSettings(file, read).skills : undefined;
  const list = Array.isArray(skills) ? skills : [];
  return new Set(list.filter((item): item is string => typeof item === "string" && item.startsWith("-")).map((item) => normalizePath(item.slice(1))));
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isExactExcludeMatch(pattern: string, folderName: string): boolean {
  return pattern === folderName || pattern === `^${escapeRegex(folderName)}$`;
}

export function normalizePath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readIf(file: string): string {
  return settingsRead(file, () => settingsText(file), () => "");
}
