import fs from "node:fs";
import path from "node:path";
import { configHarnessesForRoot, harnessesForRoot, insideRoot } from "./paths.ts";
import { loadQuarantine, loadSwitches } from "./store.ts";
import { assignmentValue, skillsConfigValue } from "./toml-edit.ts";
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

const HARNESS_DISPLAY: Record<HarnessId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  cursor: "Cursor",
  pi: "Pi",
  custom: "Custom",
};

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

export function nestedSkillParents(skills: SkillRecord[]): Set<string> {
  const parents = new Set<string>();
  for (const parent of skills) {
    const rel = parent.relativePath ?? path.basename(parent.directory);
    if (rel === ".") {
      parents.add(skillKey(parent.packId, rel));
      continue;
    }
    if (parent.isSymlink) continue;
    const hasChild = skills.some(
      (child) =>
        child !== parent &&
        normalizePath(child.directory) !== normalizePath(parent.directory) &&
        insideRoot(child.directory, [parent.directory]),
    );
    if (hasChild) parents.add(skillKey(parent.packId, rel));
  }
  return parents;
}

export function buildInstalledInventory(homes: Homes, home: string, skills: SkillRecord[]): InstalledSkillView[] {
  const claudeOverrides = readClaudeOverrides(path.join(homes.claude, "settings.json"));
  const codexText = readIf(path.join(homes.codex, "config.toml"));
  const geminiExcludes = readGeminiExcludes(path.join(homes.gemini, "skills.json"));
  const grokDisabled = readGrokDisabled(path.join(homes.grok, "config.toml"));
  const switches = loadSwitches(home);
  const quarantine = loadQuarantine(home);
  const quarantineByKey = new Map(quarantine.map((entry) => [skillKey(entry.packId, entry.relativePath), entry]));
  const linkTargets = activeLinkTargets(skills);
  const nestedParents = nestedSkillParents(skills);
  const rootById = new Map(homes.skillRoots.map((r) => [r.id, r]));

  return skills.map((skill) => {
    const rel = skill.relativePath ?? path.basename(skill.directory);
    const rootId = skill.rootId ?? (skill.packId.startsWith("installed:") ? skill.packId.slice("installed:".length) : "library");
    const root = rootById.get(rootId);
    const harnesses = skill.harnesses ?? root?.harnesses ?? harnessesForRoot(rootId);
    const configHarnesses = root?.configHarnesses ?? configHarnessesForRoot(skill.packId);
    const folderName = skill.folderName ?? path.basename(skill.directory);
    const key = skillKey(skill.packId, rel);
    const quarantinedEntry = quarantineByKey.get(key);
    const linkedBy = !skill.isSymlink ? linkTargets.get(normalizePath(skill.directory)) : undefined;
    const hasNested = nestedParents.has(key);

    const states = harnesses.map((harness) =>
      evaluateHarnessState({
        harness,
        harnesses,
        usesConfig: configHarnesses.includes(harness),
        skill,
        relativePath: rel,
        folderName,
        quarantinedEntry,
        linkedBy,
        hasNested,
        claudeOverrides,
        codexText,
        geminiExcludes,
        grokDisabled,
        switches,
      }),
    );

    return {
      ...skill,
      key,
      rootId,
      relativePath: rel,
      folderName,
      harnesses,
      states,
      quarantined: Boolean(quarantinedEntry),
      ...(linkedBy?.length ? { linkedBy } : {}),
      ...(hasNested ? { hasNested: true } : {}),
    };
  });
}

export function readHarnessSkillStates(homes: Homes, home: string, skills: SkillRecord[]): Map<string, HarnessSkillState[]> {
  return new Map(buildInstalledInventory(homes, home, skills).map((item) => [item.key, item.states]));
}

function evaluateHarnessState(ctx: {
  harness: HarnessId;
  harnesses: HarnessId[];
  usesConfig: boolean;
  skill: SkillRecord;
  relativePath: string;
  folderName: string;
  quarantinedEntry: QuarantineEntry | undefined;
  linkedBy: string[] | undefined;
  hasNested: boolean;
  claudeOverrides: Record<string, unknown>;
  codexText: string;
  geminiExcludes: string[];
  grokDisabled: Set<string>;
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
    const skillMd = path.join(skill.directory, "SKILL.md");
    const candidates = [skillMd];
    try {
      const real = fs.realpathSync(skillMd);
      if (real !== skillMd) candidates.push(real);
    } catch {}
    let codexVal = "absent";
    for (const candidate of candidates) {
      const v = skillsConfigValue(ctx.codexText, candidate);
      if (v !== "absent") {
        codexVal = v;
        break;
      }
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
    const regexMatch = ctx.geminiExcludes.find((pattern) => matchesRegexExcludePattern(pattern, folderName));
    if (regexMatch) {
      return {
        harness,
        status: "off-external",
        detail: `Matched by external exclude pattern: ${regexMatch}`,
        canToggle: false,
      };
    }
    return { harness, status: "on", canToggle: true, mode: "config" };
  }

  if (harness === "grok") {
    if (ctx.grokDisabled.has(skill.name) || ctx.grokDisabled.has(folderName)) {
      return {
        harness,
        status: "off-external",
        detail: "Disabled in Grok config.toml",
        canToggle: false,
      };
    }
  }

  return quarantineState(harness, harnesses, skill, linkedBy, hasNested);
}

function quarantineState(
  harness: HarnessId,
  harnesses: HarnessId[],
  skill: SkillRecord,
  linkedBy: string[] | undefined,
  hasNested: boolean,
): HarnessSkillState {
  if (skill.system) {
    return {
      harness,
      status: "read-only",
      detail: "Built-in system skill cannot be quarantined",
      canToggle: false,
    };
  }
  if (linkedBy?.length) {
    return {
      harness,
      status: "read-only",
      detail: `Targeted by linked skill (${linkedBy[0]})`,
      canToggle: false,
    };
  }
  if (hasNested) {
    return {
      harness,
      status: "read-only",
      detail: "Contains nested skills; cannot quarantine",
      canToggle: false,
    };
  }
  const others = harnesses.filter((h) => h !== harness).map((h) => HARNESS_DISPLAY[h] ?? h);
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

function readClaudeOverrides(file: string): Record<string, unknown> {
  const text = readIf(file);
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text) as { skillOverrides?: Record<string, unknown> };
    return parsed?.skillOverrides && typeof parsed.skillOverrides === "object" ? parsed.skillOverrides : {};
  } catch {
    return {};
  }
}

function readGeminiExcludes(file: string): string[] {
  const text = readIf(file);
  if (!text.trim()) return [];
  try {
    const parsed = JSON.parse(text) as { exclude?: unknown };
    return Array.isArray(parsed?.exclude) ? parsed.exclude.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readGrokDisabled(file: string): Set<string> {
  const text = readIf(file);
  if (!text.trim()) return new Set();
  const out = new Set<string>();
  for (const key of ["disabled", "ignore"]) {
    const raw = assignmentValue(text, "[skills]", key);
    if (raw === "absent" || !raw.startsWith("[")) continue;
    for (const match of raw.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)) {
      const value = match[1] !== undefined ? JSON.parse(`"${match[1]}"`) : match[2];
      if (typeof value === "string") out.add(value);
    }
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isExactExcludeMatch(pattern: string, folderName: string): boolean {
  return pattern === folderName || pattern === `^${escapeRegex(folderName)}$`;
}

function matchesRegexExcludePattern(pattern: string, folderName: string): boolean {
  if (isExactExcludeMatch(pattern, folderName)) return false;
  try {
    return new RegExp(`^(?:${pattern})$`).test(folderName) || new RegExp(pattern).test(folderName);
  } catch {
    return false;
  }
}

function normalizePath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function readIf(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}
