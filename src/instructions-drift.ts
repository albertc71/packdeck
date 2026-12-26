// Strictly read-only inspector for global instruction files (CLAUDE.md, AGENTS.md,
// GEMINI.md, copilot-instructions.md) and modular rules (.claude/rules/*.md,
// .cursor/rules/*.mdc). Computes exact UTF-8 byte weight, heuristic token estimate,
// per-tool totals, and symmetric side-by-side drift comparisons without modifying files.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { closedBy } from "./closed-folders.ts";
import { agentName } from "./harness-registry.ts";
import { lineDiff, splitLines, type DiffRow } from "./line-diff.ts";
import { insideRoot, insideSource, resolveHarnessHomes } from "./paths.ts";
import { isGone } from "./skills.ts";
import type { HarnessId, Homes } from "./types.ts";

export const MAX_INSTRUCTION_BYTES = 512 * 1024;
const MAX_RULE_FILES = 200;
const MAX_RULE_DEPTH = 4;

export interface InstructionToolRef {
  id: HarnessId;
  label: string;
  note?: string;
}

export interface InstructionFrontmatter {
  description?: string;
  paths?: string[];
  globs?: string[];
  alwaysApply?: boolean;
}

export interface InstructionFileRecord {
  id: string;
  category: "global-instruction" | "modular-rule";
  fileName: string;
  displayPath: string;
  path: string;
  stem: string;
  loadedBy: InstructionToolRef[];
  overriddenBy?: string;
  exists: boolean;
  readable: boolean;
  isSymlink: boolean;
  symlinkTarget?: string;
  canonicalPath?: string;
  bytes: number;
  chars: number;
  lines: number;
  // Heuristic estimate: Math.ceil(bytes / 4) for UTF-8 text.
  estimatedTokens: number;
  sha256: string | null;
  truncated: boolean;
  mtimeMs?: number;
  frontmatter?: InstructionFrontmatter;
  warnings: string[];
}

export type DriftStatus = "shared-symlink" | "identical" | "endings-only" | "drifted";

export interface InstructionDriftPair {
  id: string;
  scope: "global" | "rule-stem";
  leftId: string;
  rightId: string;
  leftPath: string;
  rightPath: string;
  status: DriftStatus;
  sameLines: number;
  removedLines: number;
  addedLines: number;
  similarity: number;
  endingsOnly: boolean;
  frontmatterOnly?: boolean;
  rows: DiffRow[] | null;
  leftText?: string;
  rightText?: string;
}

export interface ToolInstructionWeight {
  id: HarnessId;
  label: string;
  fileCount: number;
  globalCount: number;
  ruleCount: number;
  bytes: number;
  estimatedTokens: number;
}

export interface InstructionsDriftReport {
  readOnly: true;
  tokenMethod: "bytes-div-4-heuristic";
  files: InstructionFileRecord[];
  drifts: InstructionDriftPair[];
  toolWeights: ToolInstructionWeight[];
  summary: {
    globalFound: number;
    globalExpected: number;
    rulesFound: number;
    totalBytes: number;
    totalEstimatedTokens: number;
    driftedPairs: number;
    identicalPairs: number;
    sharedSymlinkPairs: number;
    warnings: number;
  };
  warnings: string[];
}

export function estimateTokensFromBytes(bytes: number): number {
  return bytes <= 0 ? 0 : Math.ceil(bytes / 4);
}

function normalizeEol(text: string): string {
  return text.replace(/\r\n|\r/g, "\n");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function compactPath(fullPath: string, userHome: string): string {
  const normFull = path.resolve(fullPath).replaceAll("\\", "/");
  const normHome = path.resolve(userHome).replaceAll("\\", "/").replace(/\/+$/, "");
  if (normFull === normHome) return "~";
  if (normFull.startsWith(`${normHome}/`)) return `~/${normFull.slice(normHome.length + 1)}`;
  return normFull;
}

function safeRealPath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? String(error);
}

// Only a link whose target is gone is broken. Any other error, such as EACCES or ELOOP, says nothing about whether the
// target is there.
function readFailure(error: unknown, isSymlink: boolean): string {
  return isSymlink && isGone(error) ? "Broken symlink" : `Could not be read (${errorCode(error)})`;
}

function safeReadlink(target: string): string | undefined {
  try {
    return fs.readlinkSync(target);
  } catch {
    return undefined;
  }
}

// Strips YAML frontmatter from modular rule files (.md / .mdc) for metadata display and body comparison.
export function splitRuleFrontmatter(text: string): { frontmatter?: InstructionFrontmatter; body: string } {
  const normalized = normalizeEol(text);
  if (!normalized.startsWith("---\n")) return { body: text };
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) return { body: text };
  const afterMarker = endIdx + 4;
  if (afterMarker < normalized.length && normalized[afterMarker] !== "\n") return { body: text };
  const rawFm = normalized.slice(4, endIdx);
  const body = afterMarker < normalized.length ? normalized.slice(afterMarker + 1) : "";
  const fm: InstructionFrontmatter = {};
  const lines = rawFm.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const match = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawVal] = match;
    const val = rawVal.trim().replace(/^(['"])(.*)\1$/, "$2");
    if (key === "description" && val) {
      fm.description = val;
    } else if (key === "alwaysApply") {
      if (val === "true") fm.alwaysApply = true;
      else if (val === "false") fm.alwaysApply = false;
    } else if (key === "paths" || key === "globs") {
      const items: string[] = [];
      if (val.startsWith("[") && val.endsWith("]")) {
        for (const piece of val.slice(1, -1).split(",")) {
          const cleaned = piece.trim().replace(/^(['"])(.*)\1$/, "$2");
          if (cleaned) items.push(cleaned);
        }
      } else if (val) {
        items.push(val);
      } else {
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i += 1;
          const item = lines[i].replace(/^\s*-\s+/, "").trim().replace(/^(['"])(.*)\1$/, "$2");
          if (item) items.push(item);
        }
      }
      if (items.length > 0) fm[key] = items;
    }
  }
  return { ...(Object.keys(fm).length > 0 ? { frontmatter: fm } : {}), body };
}

function isAllowedTarget(realTarget: string, boundaries: string[]): boolean {
  const realBoundaries = boundaries.map((b) => safeRealPath(b) ?? path.resolve(b));
  return insideRoot(realTarget, realBoundaries);
}

interface LoadedInstruction {
  record: InstructionFileRecord;
  rawText: string | null;
}

function readInstructionFile(spec: {
  id: string;
  category: "global-instruction" | "modular-rule";
  fileName: string;
  fullPath: string;
  stem: string;
  loadedBy: InstructionToolRef[];
  userHome: string;
  boundaries: string[];
}): LoadedInstruction {
  const warnings: string[] = [];
  const displayPath = compactPath(spec.fullPath, spec.userHome);
  const base: InstructionFileRecord = {
    id: spec.id,
    category: spec.category,
    fileName: spec.fileName,
    displayPath,
    path: path.resolve(spec.fullPath),
    stem: spec.stem,
    loadedBy: spec.loadedBy,
    exists: false,
    readable: false,
    isSymlink: false,
    bytes: 0,
    chars: 0,
    lines: 0,
    estimatedTokens: 0,
    sha256: null,
    truncated: false,
    warnings,
  };

  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(spec.fullPath, { bigint: true });
  } catch (error) {
    // Leave exists false on access errors so summary counts do not treat unchecked files as found.
    if (!isGone(error)) warnings.push(readFailure(error, false));
    return { record: base, rawText: null };
  }

  base.exists = true;
  if (stat.isSymbolicLink()) {
    base.isSymlink = true;
    base.symlinkTarget = safeReadlink(spec.fullPath);
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(spec.fullPath);
  } catch (error) {
    warnings.push(readFailure(error, base.isSymlink));
    return { record: base, rawText: null };
  }
  base.canonicalPath = realTarget;

  if (!isAllowedTarget(realTarget, spec.boundaries)) {
    warnings.push("Skipped file outside configured home directories");
    return { record: base, rawText: null };
  }

  let fileStat: fs.Stats;
  try {
    fileStat = fs.statSync(realTarget);
  } catch (error) {
    warnings.push(readFailure(error, base.isSymlink));
    return { record: base, rawText: null };
  }
  if (!fileStat.isFile()) {
    warnings.push("Not a regular file");
    return { record: base, rawText: null };
  }

  base.bytes = fileStat.size;
  base.mtimeMs = Math.round(fileStat.mtimeMs);
  base.estimatedTokens = estimateTokensFromBytes(fileStat.size);

  let rawBuffer: Buffer;
  let truncated = false;
  try {
    if (fileStat.size > MAX_INSTRUCTION_BYTES) {
      truncated = true;
      const fd = fs.openSync(realTarget, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        rawBuffer = Buffer.allocUnsafe(MAX_INSTRUCTION_BYTES);
        const bytesRead = fs.readSync(fd, rawBuffer, 0, MAX_INSTRUCTION_BYTES, 0);
        rawBuffer = rawBuffer.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
      warnings.push(`File exceeds ${MAX_INSTRUCTION_BYTES / 1024} KiB preview cap; diff uses first ${MAX_INSTRUCTION_BYTES / 1024} KiB`);
    } else {
      rawBuffer = fs.readFileSync(realTarget);
    }
  } catch (error) {
    warnings.push(readFailure(error, base.isSymlink));
    return { record: base, rawText: null };
  }

  const rawText = rawBuffer.toString("utf8");
  base.readable = true;
  base.truncated = truncated;
  base.chars = rawText.length;
  base.lines = splitLines(rawText).length;
  base.sha256 = sha256Text(rawText);
  if (spec.category === "modular-rule") {
    const parsed = splitRuleFrontmatter(rawText);
    if (parsed.frontmatter) base.frontmatter = parsed.frontmatter;
  }

  return { record: base, rawText };
}

function folderKey(real: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? real.toLowerCase() : real;
}

function collectRuleFiles(
  rulesDir: string,
  opts: {
    prefix: string;
    extensions: string[];
    loadedBy: InstructionToolRef[];
    userHome: string;
    boundaries: string[];
  },
  globalWarnings: string[],
): LoadedInstruction[] {
  let dirStat: fs.BigIntStats;
  try {
    dirStat = fs.lstatSync(rulesDir, { bigint: true });
  } catch (error) {
    if (!isGone(error)) {
      globalWarnings.push(`Could not read rules folder: ${compactPath(rulesDir, opts.userHome)} (${errorCode(error)})`);
    }
    return [];
  }
  let realDir: string;
  try {
    realDir = fs.realpathSync(rulesDir);
  } catch (error) {
    const shown = compactPath(rulesDir, opts.userHome);
    globalWarnings.push(
      dirStat.isSymbolicLink() && isGone(error)
        ? `Broken symlink for rules folder: ${shown}`
        : `Could not read rules folder: ${shown} (${errorCode(error)})`,
    );
    return [];
  }
  if (!isAllowedTarget(realDir, opts.boundaries)) {
    globalWarnings.push(`Skipped rules folder outside home directories: ${compactPath(rulesDir, opts.userHome)}`);
    return [];
  }

  const found: LoadedInstruction[] = [];
  const visited = new Map<string, string>();
  let hitFileCap = false;
  const noteFileCap = () => {
    if (hitFileCap) return;
    hitFileCap = true;
    globalWarnings.push(`Stopped scanning ${compactPath(rulesDir, opts.userHome)} at ${MAX_RULE_FILES} rule files`);
  };

  interface AncestorDir {
    key: string;
    shown: string;
  }

  // Deferred so plain subfolders claim their canonical paths before symlinked folders pointing at them.
  const pendingLinks: Array<{ full: string; real: string; depth: number; ancestors: AncestorDir[] }> = [];

  const readRule = (full: string) => {
    if (found.length >= MAX_RULE_FILES) {
      noteFileCap();
      return;
    }
    const rel = path.relative(rulesDir, full).replaceAll("\\", "/");
    const stem = rel.replace(/\.(mdc|md)$/i, "").toLowerCase();
    found.push(
      readInstructionFile({
        id: `rule:${opts.prefix}:${rel}`,
        category: "modular-rule",
        fileName: rel,
        fullPath: full,
        stem,
        loadedBy: opts.loadedBy,
        userHome: opts.userHome,
        boundaries: opts.boundaries,
      }),
    );
  };

  // Reported together after each scan: a linked folder may hold a package tree with hundreds of folders past the limit.
  let tooDeep: string[] = [];

  const walk = (dir: string, real: string, depth: number, ancestors: AncestorDir[], linked = false) => {
    const shown = compactPath(dir, opts.userHome);
    const key = folderKey(real);

    const loopOrigin = ancestors.find((anc) => insideSource(anc.key, key));
    if (loopOrigin) {
      globalWarnings.push(
        loopOrigin.key === key
          ? `Skipped rules folder symlink loop: ${shown} (leads back to ${loopOrigin.shown})`
          : `Skipped rules folder symlink loop: ${shown} (contains ${loopOrigin.shown})`,
      );
      return;
    }

    const alreadyAt = visited.get(key);
    if (alreadyAt) {
      globalWarnings.push(`Skipped duplicate rules folder: ${shown} (already scanned at ${alreadyAt})`);
      return;
    }

    if (depth > MAX_RULE_DEPTH) {
      tooDeep.push(shown);
      return;
    }

    if (found.length >= MAX_RULE_FILES) {
      noteFileCap();
      if (linked) globalWarnings.push(`Skipped rules folder past the ${MAX_RULE_FILES} rule file limit: ${shown}`);
      return;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      globalWarnings.push(`Could not list rules folder: ${shown} (${errorCode(error)})`);
      return;
    }
    // A folder without search permission can still be listed, but nothing inside it can be opened.
    const closed = closedBy(dir);
    if (closed) {
      globalWarnings.push(`Could not read rules folder: ${compactPath(dir, opts.userHome)} (${errorCode(closed)})`);
      return;
    }

    // Record only after listing and search both succeed so a second link to a closed folder still reports EACCES.
    visited.set(key, shown);
    const nextAncestors: AncestorDir[] = [...ancestors, { key, shown }];

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, path.join(real, entry.name), depth + 1, nextAncestors);
        continue;
      }
      const lower = entry.name.toLowerCase();
      const isRuleExt = opts.extensions.some((ext) => lower.endsWith(ext));
      if (entry.isFile()) {
        if (isRuleExt) readRule(full);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;

      const linkShown = compactPath(full, opts.userHome);
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(full);
      } catch (error) {
        if (isRuleExt) {
          readRule(full);
        } else {
          globalWarnings.push(
            isGone(error)
              ? `Broken symlink for rules folder: ${linkShown}`
              : `Could not read rules folder: ${linkShown} (${errorCode(error)})`,
          );
        }
        continue;
      }

      let targetStat: fs.Stats;
      try {
        targetStat = fs.statSync(realTarget);
      } catch (error) {
        if (isRuleExt) {
          readRule(full);
        } else if (!isAllowedTarget(realTarget, opts.boundaries)) {
          globalWarnings.push(`Skipped rules folder outside home directories: ${linkShown}`);
        } else {
          globalWarnings.push(
            isGone(error)
              ? `Broken symlink for rules folder: ${linkShown}`
              : `Could not read rules folder: ${linkShown} (${errorCode(error)})`,
          );
        }
        continue;
      }

      if (targetStat.isDirectory()) {
        if (!isAllowedTarget(realTarget, opts.boundaries)) {
          globalWarnings.push(`Skipped rules folder outside home directories: ${linkShown}`);
          continue;
        }
        pendingLinks.push({ full, real: realTarget, depth: depth + 1, ancestors: nextAncestors });
        continue;
      }

      if (isRuleExt) readRule(full);
    }
  };

  const scan = (dir: string, real: string, depth: number, ancestors: AncestorDir[], linked: boolean) => {
    tooDeep = [];
    walk(dir, real, depth, ancestors, linked);
    if (tooDeep.length === 1) globalWarnings.push(`Skipped rules folder deeper than ${MAX_RULE_DEPTH} levels: ${tooDeep[0]}`);
    if (tooDeep.length > 1) {
      globalWarnings.push(
        `Skipped ${tooDeep.length} folders deeper than ${MAX_RULE_DEPTH} levels in rules folder: ${compactPath(dir, opts.userHome)} (first ${tooDeep[0]})`,
      );
    }
  };

  scan(rulesDir, realDir, 0, [], false);
  // Scanning a linked folder can add more links, and for...of reaches those too.
  for (const next of pendingLinks) scan(next.full, next.real, next.depth, next.ancestors, true);
  return found;
}

export function compareInstructionPair(
  left: { id: string; displayPath: string; canonicalPath?: string; sha256: string | null; text: string },
  right: { id: string; displayPath: string; canonicalPath?: string; sha256: string | null; text: string },
  scope: "global" | "rule-stem",
): InstructionDriftPair {
  // Canonicalize pair ordering so comparison results are symmetric and order-independent.
  const [a, b] = left.id.localeCompare(right.id) <= 0 ? [left, right] : [right, left];
  const sharedSymlink = Boolean(a.canonicalPath && b.canonicalPath && a.canonicalPath === b.canonicalPath);
  const rawIdentical = a.sha256 !== null && a.sha256 === b.sha256;

  let frontmatterOnly = false;
  let compareLeft = a.text;
  let compareRight = b.text;
  if (scope === "rule-stem" && !sharedSymlink && !rawIdentical) {
    const aSplit = splitRuleFrontmatter(a.text);
    const bSplit = splitRuleFrontmatter(b.text);
    const hasFrontmatter = aSplit.body !== a.text || bSplit.body !== b.text;
    if (hasFrontmatter) {
      const bodyRows = lineDiff(aSplit.body, bSplit.body);
      const bodiesSameText = bodyRows !== null && bodyRows.every((row) => row.kind === "same");
      if (bodiesSameText) {
        const fullRows = lineDiff(a.text, b.text);
        if (fullRows === null || fullRows.some((row) => row.kind !== "same")) frontmatterOnly = true;
      } else {
        compareLeft = aSplit.body;
        compareRight = bSplit.body;
      }
    }
  }

  const rows = sharedSymlink || rawIdentical ? [] : lineDiff(compareLeft, compareRight);
  // Match improveDiff (src/build-draft.ts): differing raw text where every aligned line row is
  // "same" means only line endings or the final line break differ.
  const endingsOnly = !sharedSymlink && !rawIdentical && !frontmatterOnly && rows !== null && rows.every((row) => row.kind === "same");

  let status: DriftStatus = "drifted";
  if (sharedSymlink) status = "shared-symlink";
  else if (rawIdentical) status = "identical";
  else if (endingsOnly) status = "endings-only";

  let sameLines = 0;
  let removedLines = 0;
  let addedLines = 0;
  if (sharedSymlink || rawIdentical) {
    sameLines = splitLines(a.text).length;
  } else if (rows) {
    for (const row of rows) {
      if (row.kind === "same") sameLines += 1;
      else if (row.kind === "removed") removedLines += 1;
      else addedLines += 1;
    }
  }

  const denom = sameLines * 2 + removedLines + addedLines;
  const similarity = sharedSymlink || rawIdentical
    ? 100
    : rows
      ? denom === 0 ? 100 : Math.round(((sameLines * 2) / denom) * 100)
      : 0;

  return {
    id: `${a.id}::${b.id}`,
    scope,
    leftId: a.id,
    rightId: b.id,
    leftPath: a.displayPath,
    rightPath: b.displayPath,
    status,
    sameLines,
    removedLines,
    addedLines,
    similarity,
    endingsOnly,
    ...(frontmatterOnly ? { frontmatterOnly: true } : {}),
    rows,
    ...(rows === null
      ? {
          leftText: compareLeft,
          rightText: compareRight,
        }
      : {}),
  };
}

export function scanInstructionsAndRules(homes: Homes): InstructionsDriftReport {
  const resolved = resolveHarnessHomes(homes);
  const userHome = resolved.userHome;
  const geminiParent = path.basename(resolved.gemini) === "config" ? path.dirname(resolved.gemini) : resolved.gemini;
  const boundaries = [
    userHome,
    resolved.claude,
    resolved.codex,
    resolved.grok,
    resolved.gemini,
    geminiParent,
    resolved.pi,
    resolved.copilot,
    resolved.opencode,
    resolved.cursor,
    resolved.agents,
  ];
  const warnings: string[] = [];

  const primaryGlobals: Array<{
    id: string;
    fileName: string;
    fullPath: string;
    loadedBy: InstructionToolRef[];
    optional?: boolean;
  }> = [
    {
      id: "global:claude:CLAUDE.md",
      fileName: "CLAUDE.md",
      fullPath: path.join(resolved.claude, "CLAUDE.md"),
      loadedBy: [{ id: "claude", label: "Claude Code" }],
    },
    {
      id: "global:codex:AGENTS.md",
      fileName: "AGENTS.md",
      fullPath: path.join(resolved.codex, "AGENTS.md"),
      loadedBy: [{ id: "codex", label: "Codex" }],
    },
    {
      id: "global:grok:AGENTS.md",
      fileName: "AGENTS.md",
      fullPath: path.join(resolved.grok, "AGENTS.md"),
      loadedBy: [{ id: "grok", label: agentName("grok") }],
    },
    {
      id: "global:gemini:GEMINI.md",
      fileName: "GEMINI.md",
      fullPath: path.join(geminiParent, "GEMINI.md"),
      loadedBy: [{ id: "antigravity", label: "Antigravity" }],
    },
    {
      id: "global:copilot:copilot-instructions.md",
      fileName: "copilot-instructions.md",
      fullPath: path.join(resolved.copilot, "copilot-instructions.md"),
      loadedBy: [{ id: "copilot", label: "GitHub Copilot CLI" }],
    },
    {
      id: "global:pi:AGENTS.md",
      fileName: "AGENTS.md",
      fullPath: path.join(resolved.pi, "AGENTS.md"),
      loadedBy: [{ id: "pi", label: "Pi" }],
      optional: true,
    },
    {
      id: "global:opencode:AGENTS.md",
      fileName: "AGENTS.md",
      fullPath: path.join(resolved.opencode, "AGENTS.md"),
      loadedBy: [{ id: "opencode", label: "OpenCode" }],
      optional: true,
    },
    {
      id: "global:agents:AGENTS.md",
      fileName: "AGENTS.md",
      fullPath: path.join(resolved.agents, "AGENTS.md"),
      loadedBy: [{ id: "agents", label: "Shared (.agents)", note: "shared instructions folder" }],
      optional: true,
    },
    {
      id: "global:gemini-config:GEMINI.md",
      fileName: "GEMINI.md",
      fullPath: path.join(resolved.gemini, "GEMINI.md"),
      loadedBy: [{ id: "antigravity", label: "Antigravity", note: "config folder" }],
      optional: true,
    },
    {
      id: "global:codex:AGENTS.override.md",
      fileName: "AGENTS.override.md",
      fullPath: path.join(resolved.codex, "AGENTS.override.md"),
      loadedBy: [{ id: "codex", label: "Codex", note: "overrides ~/.codex/AGENTS.md when non-empty" }],
      optional: true,
    },
  ];

  const loadedGlobals: LoadedInstruction[] = [];
  const seenGlobalPaths = new Set<string>();
  for (const spec of primaryGlobals) {
    const resolvedKey = path.resolve(spec.fullPath);
    if (seenGlobalPaths.has(resolvedKey)) continue;
    const item = readInstructionFile({
      id: spec.id,
      category: "global-instruction",
      fileName: spec.fileName,
      fullPath: spec.fullPath,
      stem: spec.fileName.replace(/\.md$/i, "").toLowerCase(),
      loadedBy: spec.loadedBy,
      userHome,
      boundaries,
    });
    if (spec.optional && !item.record.exists && item.record.warnings.length === 0) continue;
    seenGlobalPaths.add(resolvedKey);
    loadedGlobals.push(item);
  }

  // Codex loads only the first non-empty file of AGENTS.override.md and AGENTS.md in its home.
  const codexOverride = loadedGlobals.find((item) => item.record.id === "global:codex:AGENTS.override.md");
  const codexOverrideReadable = Boolean(codexOverride?.record.readable && codexOverride.rawText !== null);
  const codexOverrideActive = codexOverrideReadable && codexOverride!.rawText!.trim().length > 0;
  if (codexOverride && codexOverrideReadable && !codexOverrideActive) {
    codexOverride.record.loadedBy = [];
    codexOverride.record.warnings.push("Empty file; Codex falls back to ~/.codex/AGENTS.md");
  }
  if (codexOverrideActive && codexOverride) {
    const codexDefault = loadedGlobals.find((item) => item.record.id === "global:codex:AGENTS.md");
    if (codexDefault && codexDefault.record.exists) {
      codexDefault.record.loadedBy = [];
      codexDefault.record.overriddenBy = codexOverride.record.displayPath;
    }
  }

  const claudeRules = collectRuleFiles(
    path.join(resolved.claude, "rules"),
    {
      prefix: "claude",
      extensions: [".md"],
      loadedBy: [{ id: "claude", label: "Claude Code" }],
      userHome,
      boundaries,
    },
    warnings,
  );

  const cursorRules = collectRuleFiles(
    path.join(resolved.cursor, "rules"),
    {
      prefix: "cursor",
      extensions: [".mdc", ".md"],
      loadedBy: [
        { id: "grok", label: agentName("grok"), note: "reads .cursor/rules" },
        { id: "cursor", label: agentName("cursor") },
      ],
      userHome,
      boundaries,
    },
    warnings,
  );

  const allLoaded = [...loadedGlobals, ...claudeRules, ...cursorRules];
  allLoaded.sort((a, b) =>
    (a.record.category === b.record.category ? 0 : a.record.category === "global-instruction" ? -1 : 1)
    || a.record.id.localeCompare(b.record.id),
  );

  const drifts: InstructionDriftPair[] = [];
  const readableGlobals = loadedGlobals
    .filter((item) => item.record.readable && item.rawText !== null)
    .sort((a, b) => a.record.id.localeCompare(b.record.id));
  for (let i = 0; i < readableGlobals.length; i += 1) {
    for (let j = i + 1; j < readableGlobals.length; j += 1) {
      const a = readableGlobals[i];
      const b = readableGlobals[j];
      drifts.push(
        compareInstructionPair(
          { id: a.record.id, displayPath: a.record.displayPath, canonicalPath: a.record.canonicalPath, sha256: a.record.sha256, text: a.rawText! },
          { id: b.record.id, displayPath: b.record.displayPath, canonicalPath: b.record.canonicalPath, sha256: b.record.sha256, text: b.rawText! },
          "global",
        ),
      );
    }
  }

  const rulesByStem = new Map<string, LoadedInstruction[]>();
  for (const rule of [...claudeRules, ...cursorRules]) {
    if (!rule.record.readable || rule.rawText === null) continue;
    const list = rulesByStem.get(rule.record.stem) ?? [];
    list.push(rule);
    rulesByStem.set(rule.record.stem, list);
  }
  for (const list of rulesByStem.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.record.id.localeCompare(b.record.id));
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        drifts.push(
          compareInstructionPair(
            { id: a.record.id, displayPath: a.record.displayPath, canonicalPath: a.record.canonicalPath, sha256: a.record.sha256, text: a.rawText! },
            { id: b.record.id, displayPath: b.record.displayPath, canonicalPath: b.record.canonicalPath, sha256: b.record.sha256, text: b.rawText! },
            "rule-stem",
          ),
        );
      }
    }
  }

  drifts.sort((a, b) =>
    (a.scope === b.scope ? 0 : a.scope === "global" ? -1 : 1)
    || (a.status === b.status ? 0 : a.status === "drifted" ? -1 : b.status === "drifted" ? 1 : 0)
    || a.id.localeCompare(b.id),
  );

  const weightMap = new Map<HarnessId, ToolInstructionWeight>([
    ["claude", { id: "claude", label: "Claude Code", fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 }],
    ["codex", { id: "codex", label: "Codex", fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 }],
    ["grok", { id: "grok", label: agentName("grok"), fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 }],
    ["antigravity", { id: "antigravity", label: "Antigravity", fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 }],
    ["copilot", { id: "copilot", label: "GitHub Copilot CLI", fileCount: 0, globalCount: 0, ruleCount: 0, bytes: 0, estimatedTokens: 0 }],
  ]);

  let globalFound = 0;
  let rulesFound = 0;
  let totalBytes = 0;
  let totalEstimatedTokens = 0;
  let fileWarnings = warnings.length;
  const files: InstructionFileRecord[] = allLoaded.map(({ record }) => {
    fileWarnings += record.warnings.length;
    if (record.exists) {
      if (record.category === "global-instruction") globalFound += 1;
      else rulesFound += 1;
      totalBytes += record.bytes;
      totalEstimatedTokens += record.estimatedTokens;
      for (const tool of record.loadedBy) {
        const entry = weightMap.get(tool.id) ?? {
          id: tool.id,
          label: tool.label,
          fileCount: 0,
          globalCount: 0,
          ruleCount: 0,
          bytes: 0,
          estimatedTokens: 0,
        };
        entry.fileCount += 1;
        if (record.category === "global-instruction") entry.globalCount += 1;
        else entry.ruleCount += 1;
        entry.bytes += record.bytes;
        entry.estimatedTokens += record.estimatedTokens;
        weightMap.set(tool.id, entry);
      }
    }
    return record;
  });

  const toolWeights = [...weightMap.values()].sort((a, b) => b.bytes - a.bytes || a.label.localeCompare(b.label));

  return {
    readOnly: true,
    tokenMethod: "bytes-div-4-heuristic",
    files,
    drifts,
    toolWeights,
    summary: {
      globalFound,
      globalExpected: loadedGlobals.length,
      rulesFound,
      totalBytes,
      totalEstimatedTokens,
      driftedPairs: drifts.filter((d) => d.status === "drifted" || d.status === "endings-only").length,
      identicalPairs: drifts.filter((d) => d.status === "identical").length,
      sharedSymlinkPairs: drifts.filter((d) => d.status === "shared-symlink").length,
      warnings: fileWarnings,
    },
    warnings,
  };
}
