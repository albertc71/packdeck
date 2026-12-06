import fs from "node:fs";
import path from "node:path";
import { harnessesForRoot } from "./paths.ts";
import { loadQuarantine, loadState, loadSwitches } from "./store.ts";
import { assignmentValue, skillsConfigValue } from "./toml-edit.ts";
import type {
  HarnessId,
  HarnessSkillState,
  Homes,
  QuarantineEntry,
  SkillRecord,
  SkillSwitch,
  StateFile,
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
}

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

export function readHarnessSkillStates(
  homes: Homes,
  home: string,
  skills: SkillRecord[],
): Map<string, HarnessSkillState[]> {
  const claudeOverrides = readClaudeOverrides(path.join(homes.claude, "settings.json"));
  const codexFile = path.join(homes.codex, "config.toml");
  const codexText = readIf(codexFile);
  const geminiExcludes = readGeminiExcludes(path.join(homes.gemini, "skills.json"));
  const grokDisabled = readGrokDisabled(path.join(homes.grok, "config.toml"));
  const switches = loadSwitches(home);
  const state = loadState(home);
  const quarantine = loadQuarantine(home);
  const linkTargets = activeLinkTargets(skills);

  const result = new Map<string, HarnessSkillState[]>();
  for (const skill of skills) {
    const rel = skill.relativePath ?? path.basename(skill.directory);
    const rootId = skill.rootId ?? (skill.packId.startsWith("installed:") ? skill.packId.slice("installed:".length) : "library");
    const harnesses = skill.harnesses ?? harnessesForRoot(rootId);
    const folderName = skill.folderName ?? path.basename(skill.directory);
    const quarantinedEntry = quarantine.find((entry) => entry.packId === skill.packId && entry.relativePath === rel);
    const linkedBy = !skill.isSymlink ? linkTargets.get(normalizePath(skill.directory)) : undefined;

    const states = harnesses.map((harness) =>
      evaluateHarnessState({
        harness,
        rootId,
        skill,
        relativePath: rel,
        folderName,
        quarantinedEntry,
        linkedBy,
        claudeOverrides,
        codexFile,
        codexText,
        geminiExcludes,
        grokDisabled,
        switches,
        state,
      }),
    );
    result.set(skillKey(skill.packId, rel), states);
  }
  return result;
}

export function buildInstalledInventory(homes: Homes, home: string, skills: SkillRecord[]): InstalledSkillView[] {
  const stateMap = readHarnessSkillStates(homes, home, skills);
  const quarantine = loadQuarantine(home);
  const linkTargets = activeLinkTargets(skills);
  return skills.map((skill) => {
    const rel = skill.relativePath ?? path.basename(skill.directory);
    const rootId = skill.rootId ?? (skill.packId.startsWith("installed:") ? skill.packId.slice("installed:".length) : "library");
    const folderName = skill.folderName ?? path.basename(skill.directory);
    const harnesses = skill.harnesses ?? harnessesForRoot(rootId);
    const key = skillKey(skill.packId, rel);
    const quarantined = quarantine.some((entry) => entry.packId === skill.packId && entry.relativePath === rel);
    const linkedBy = !skill.isSymlink ? linkTargets.get(normalizePath(skill.directory)) : undefined;
    return {
      ...skill,
      key,
      rootId,
      relativePath: rel,
      folderName,
      harnesses,
      states: stateMap.get(key) ?? [],
      quarantined,
      ...(linkedBy?.length ? { linkedBy } : {}),
    };
  });
}

function evaluateHarnessState(ctx: {
  harness: HarnessId;
  rootId: string;
  skill: SkillRecord;
  relativePath: string;
  folderName: string;
  quarantinedEntry: QuarantineEntry | undefined;
  linkedBy: string[] | undefined;
  claudeOverrides: Record<string, unknown>;
  codexFile: string;
  codexText: string;
  geminiExcludes: string[];
  grokDisabled: Set<string>;
  switches: SkillSwitch[];
  state: StateFile;
}): HarnessSkillState {
  const { harness, rootId, skill, relativePath, folderName, quarantinedEntry, linkedBy } = ctx;
  if (quarantinedEntry) {
    return {
      harness,
      status: "quarantined",
      detail: "Disabled via Packdeck quarantine",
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

  if (harness === "claude") {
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

  if (harness === "codex") {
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

  if (harness === "antigravity") {
    if (rootId === "gemini") {
      const matched = ctx.geminiExcludes.some((pattern) => matchesExcludePattern(pattern, folderName));
      if (matched) {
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
    // Antigravity skills.json top-level exclude does not filter ~/.agents/skills.
    return quarantineState(harness, skill, linkedBy, "Antigravity skills.json does not filter ~/.agents/skills");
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
    return quarantineState(harness, skill, linkedBy, "Grok config.toml is locked (PACK-23)");
  }

  return quarantineState(harness, skill, linkedBy);
}

function quarantineState(
  harness: HarnessId,
  skill: SkillRecord,
  linkedBy: string[] | undefined,
  extraReason?: string,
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
  return {
    harness,
    status: "on",
    ...(extraReason ? { detail: `${extraReason}; uses safe quarantine` } : {}),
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

export function matchesExcludePattern(pattern: string, folderName: string): boolean {
  if (pattern === folderName) return true;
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
