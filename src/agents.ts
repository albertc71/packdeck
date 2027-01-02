import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyAfterMove, checkGrokSubagentToggle, editGrokSubagentToggles, grokConfigFile, journalHasPointer, settingsPlace, type ApplyOptions } from "./apply.ts";
import { closedFolderCliCode, couldNotOpen, folderEntries, isLeftOut, leftOutItem, leftOutSwitch, reportClosedEntry } from "./closed-folders.ts";
import {
  AGENT_ROOTS,
  readGrokCompatState,
  readGrokSubagentTogglesFromFile,
  SKIP_DIRS,
  tomlScalarParts,
  type DedupeOverlap,
  type DedupeWarning,
} from "./dedupe.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { HARNESSES, agentName, reloadLine } from "./harness-registry.ts";
import { normalizePath } from "./harness-state.ts";
import { isOpenFolder, sharedFolderAgents } from "./harnesses.ts";
import type { HookLeftOut } from "./hooks.ts";
import { entityAllowRoots, insideRoot, linkPlaces, linkSteps, packFilesRoot, readBoundedFile, resolveHarnessHomes, sameSpelling } from "./paths.ts";
import { packParts, SOURCE_LIMITS, type Inventory } from "./plugin-parts.ts";
import { checkedMove, quarantineEntity, restoreQuarantinedEntity, runAllOrNone, type QuarantineEntityInput, type SwitchStep } from "./quarantine.ts";
import { resolveLinks, spellOut } from "./resolve-links.ts";
import { assertPlainWritableSettingsTarget } from "./settings-access.ts";
import type { DiscoverOptions } from "./skills.ts";
import { cliCodeOf, combineCliErrorCodes, loadEntityQuarantine, loadPacks, nothingSwitched, packageRunnersAllowed, PackdeckError, readState, settingsRead, unreadInLibrary, type CliErrorCode } from "./store.ts";
import { readTomlTopLevel, tomlTableHeaders } from "./toml-edit.ts";
import type {
  AgentKind,
  AgentRecord,
  ApplyReport,
  EntityStateStatus,
  HarnessEntityState,
  HarnessId,
  Homes,
  StateFile,
} from "./types.ts";

const MAX_SCAN_FILE_BYTES = 1024 * 1024;

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeRealPath(target: string): string | null {
  try {
    return resolveLinks(target);
  } catch {
    return null;
  }
}

interface AgentDirSpec {
  dir: string;
  rootId: string;
  packId: string;
  agentKind: AgentKind;
  relativeBase: string;
  harnesses: HarnessId[];
  allowNestedAgentMd?: boolean;
  acceptToml?: boolean;
}

// What an agent reads in a subagent folder: either a scanned folder itself (alongside the file shapes it accepts, since
// a quarantined subagent is no longer an entry in it), or the file path the agent opens through a link or nested
// agent.md.
interface AgentReaders {
  agents: HarnessId[];
  steps: Array<{ place: string; asFolder: boolean }>;
  folder?: string;
  acceptToml?: boolean;
  allowNestedAgentMd?: boolean;
}

function installedAgentDirs(homes: Homes, { includeLeftOut = false } = {}): { dirs: AgentDirSpec[]; grokConfigFile: string; homeScope: string } {
  const resolved = resolveHarnessHomes(homes);
  const grokConfigFile = path.join(homes.grok, "config.toml");
  const homeScope = homes.userHome ?? "";
  // A left-out ~/.grok (emptied, lost or closed) stays off the scan so switches never write there,
  // but still counts as a reader of Claude Code and Cursor subagents because its files may return.
  const grokLeftOut = includeLeftOut && isLeftOut(homes.grok);
  const grokExists = grokLeftOut || isOpenFolder(homes.grok);
  // Grok 2.0.15 still discovers ~/.claude/agents even when compat.claude.agents is false.
  const claudeHarnesses: HarnessId[] = grokExists ? ["claude", "grok"] : ["claude"];
  const cursorHarnesses: HarnessId[] = grokExists && (grokLeftOut || readGrokCompatState(grokConfigFile, undefined, homeScope).cursor.agents)
    ? ["cursor", "grok"]
    : ["cursor"];
  const sharedHarnesses = sharedFolderAgents(homes);
  const dirs: AgentDirSpec[] = [
    { dir: path.join(homes.claude, "agents"), rootId: "claude", packId: "installed:claude", agentKind: "agent", relativeBase: homes.claude, harnesses: claudeHarnesses },
    { dir: path.join(homes.grok, "agents"), rootId: "grok", packId: "installed:grok", agentKind: "agent", relativeBase: homes.grok, harnesses: ["grok"] },
    { dir: path.join(homes.grok, "personas"), rootId: "grok", packId: "installed:grok", agentKind: "persona", relativeBase: homes.grok, harnesses: ["grok"], acceptToml: true },
    { dir: path.join(homes.codex, "agents"), rootId: "codex", packId: "installed:codex", agentKind: "agent", relativeBase: homes.codex, harnesses: ["codex"], acceptToml: true },
    { dir: path.join(homes.gemini, "agents"), rootId: "gemini", packId: "installed:gemini", agentKind: "agent", relativeBase: homes.gemini, harnesses: ["antigravity"], allowNestedAgentMd: true },
    { dir: path.join(resolved.pi, "agents"), rootId: "pi", packId: "installed:pi", agentKind: "agent", relativeBase: resolved.pi, harnesses: ["pi"] },
    { dir: path.join(resolved.copilot, "agents"), rootId: "copilot", packId: "installed:copilot", agentKind: "agent", relativeBase: resolved.copilot, harnesses: ["copilot"] },
    { dir: path.join(resolved.kimi, "agents"), rootId: "kimi", packId: "installed:kimi", agentKind: "agent", relativeBase: resolved.kimi, harnesses: ["kimi"] },
    { dir: path.join(resolved.kimiCode, "agents"), rootId: "kimi-code", packId: "installed:kimi-code", agentKind: "agent", relativeBase: resolved.kimiCode, harnesses: ["kimi"] },
    { dir: path.join(resolved.opencode, "agents"), rootId: "opencode", packId: "installed:opencode", agentKind: "agent", relativeBase: resolved.opencode, harnesses: ["opencode"] },
    { dir: path.join(resolved.opencode, "agent"), rootId: "opencode", packId: "installed:opencode", agentKind: "agent", relativeBase: resolved.opencode, harnesses: ["opencode"] },
    { dir: path.join(resolved.cursor, "agents"), rootId: "cursor", packId: "installed:cursor", agentKind: "agent", relativeBase: resolved.cursor, harnesses: cursorHarnesses },
    { dir: path.join(resolved.agents, "agents"), rootId: "agents", packId: "installed:agents", agentKind: "agent", relativeBase: resolved.agents, harnesses: sharedHarnesses, allowNestedAgentMd: true },
  ];
  return { dirs, grokConfigFile, homeScope };
}

function noteDirReaders(
  readBy: AgentReaders[],
  dir: string,
  agents: HarnessId[],
  { acceptToml = false, allowNestedAgentMd = false }: { acceptToml?: boolean; allowNestedAgentMd?: boolean },
): void {
  const dirSteps = linkSteps(dir);
  readBy.push({ agents, steps: dirSteps, folder: dirSteps.at(-1)?.place, acceptToml, allowNestedAgentMd });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const lower = entry.name.toLowerCase();
    const acceptedFile = lower.endsWith(".md") || (acceptToml && lower.endsWith(".toml"));
    if (entry.isSymbolicLink() && acceptedFile) {
      readBy.push({ agents, steps: linkSteps(full) });
    }
    if (allowNestedAgentMd && (entry.isDirectory() || entry.isSymbolicLink())) {
      readBy.push({ agents, steps: linkSteps(path.join(full, "agent.md")) });
    }
  }
}

export function agentReaders(homes: Homes): AgentReaders[] {
  const readBy: AgentReaders[] = [];
  for (const spec of installedAgentDirs(homes, { includeLeftOut: true }).dirs) {
    noteDirReaders(readBy, spec.dir, spec.harnesses, spec);
  }
  return readBy;
}

export function agentReadersAt(readBy: AgentReaders[], target: string, isDir: boolean): Set<HarnessId> {
  const name = path.basename(target);
  const lower = name.toLowerCase();
  const targetParent = sameSpelling(linkPlaces(path.dirname(target)).at(-1)!);
  const place = path.join(targetParent, sameSpelling(name));
  return new Set(readBy.filter((reader) => {
    if (reader.folder !== undefined) {
      if (sameSpelling(reader.folder) === targetParent) {
        return isDir ? Boolean(reader.allowNestedAgentMd) : (lower.endsWith(".md") || (Boolean(reader.acceptToml) && lower.endsWith(".toml")));
      }
      return isDir && reader.steps.some(({ place: at }) => insideRoot(sameSpelling(at), [place]));
    }
    return reader.steps.some(({ place: at, asFolder }) => {
      const spelled = sameSpelling(at);
      return isDir ? (asFolder && insideRoot(spelled, [place])) : (!asFolder && spelled === place);
    });
  }).flatMap(({ agents }) => agents));
}

const agentHarnessList = new Intl.ListFormat("en-GB");

// The agents this switch would change when it cannot be for one agent alone, or none when it can or changes nothing. The
// readers are looked up now: a quarantined record names only those of when it was switched off, and a link can lead
// another agent to the same file or folder. Grok Build's [subagents.toggle] edits only its own config, so mode "config"
// never affects another agent.
function sharedAgentReaders(readBy: AgentReaders[], agent: AgentRecord, enabled: boolean, harness: HarnessId): HarnessId[] {
  const { mode } = agent.states.find((state) => state.harness === harness)!;
  if (mode !== "quarantine") return [];
  if (enabled !== Boolean(agent.quarantined)) return [];
  const target = agent.quarantineTarget ?? agent.sourceFile;
  const isDir = path.resolve(agent.sourceFile) !== path.resolve(target);
  const readers = agentReadersAt(readBy, target, isDir);
  return [...readers].every((reader) => reader === harness) ? [] : [...readers];
}

// Why a command cannot switch this subagent for the one agent it names, or null when it can.
function sharedAgentHarness(readBy: AgentReaders[], agent: AgentRecord, enabled: boolean, harness: HarnessId): string | null {
  const readers = sharedAgentReaders(readBy, agent, enabled, harness);
  if (!readers.length) return null;
  return `agent ${agent.id} comes from ${agent.quarantineTarget ?? agent.sourceFile}, which ${agentHarnessList.format(readers)} read${readers.length === 1 ? "s" : ""}, so it cannot be switched for ${harness} alone`;
}

function harnessReloadLine(harness: HarnessId): string | null {
  const spec = HARNESSES.find((item) => item.id === harness);
  return spec ? reloadLine(spec) : null;
}

function stripFrontMatterBody(text: string): string {
  const match = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

function parseMarkdownMetadata(bytes: Buffer, fallbackName: string): {
  name: string;
  description?: string;
  model?: string;
  tools?: string[];
  frontmatter?: Record<string, unknown>;
} {
  const text = bytes.subarray(0, SKILL_MD_BYTES).toString("utf8");
  const parsed = readFrontMatter(text);
  if (!parsed.present) return { name: fallbackName };

  const fm: Record<string, unknown> = {};
  for (const [key, field] of parsed.fields.entries()) {
    fm[key] = field.list ?? field.value;
  }
  const name = frontMatterText(parsed, "name") ?? fallbackName;
  const description = frontMatterText(parsed, "description") ?? undefined;
  const model = frontMatterText(parsed, "model") ?? undefined;
  const toolsField = parsed.fields.get("tools") ?? parsed.fields.get("allowed-tools");
  let tools: string[] | undefined;
  if (toolsField) {
    if (toolsField.list) {
      tools = toolsField.list.map((t) => t.trim()).filter(Boolean);
    } else if (toolsField.value.trim()) {
      tools = toolsField.value.split(",").map((t) => t.trim()).filter(Boolean);
    }
  }
  return {
    name,
    ...(description ? { description } : {}),
    ...(model ? { model } : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(Object.keys(fm).length > 0 ? { frontmatter: fm } : {}),
  };
}

function parseTomlPersonaMetadata(bytes: Buffer, fallbackName: string): {
  name: string;
  description?: string;
  model?: string;
  tools?: string[];
  frontmatter?: Record<string, unknown>;
} {
  const text = bytes.subarray(0, SKILL_MD_BYTES).toString("utf8");
  const top = readTomlTopLevel(text);
  const name = typeof top.name === "string" && top.name.trim() ? top.name.trim() : fallbackName;
  const description = typeof top.description === "string" && top.description.trim()
    ? top.description.trim()
    : undefined;
  const model = typeof top.model === "string" && top.model.trim() ? top.model.trim() : undefined;
  const tools = Array.isArray(top.tools)
    ? top.tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : undefined;
  return {
    name,
    ...(description ? { description } : {}),
    ...(model ? { model } : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(Object.keys(top).length > 0 ? { frontmatter: top } : {}),
  };
}

function stemAgentName(fileName: string): string {
  return fileName.replace(/\.(?:agent\.md|md|toml)$/i, "");
}

function scanAgentDir(
  dir: string,
  opts: {
    rootId: string;
    packId: string;
    agentKind: AgentKind;
    relativeBase: string;
    harnesses: HarnessId[];
    grokConfigFile: string;
    grokToggles: Record<string, boolean>;
    state: StateFile;
    stateError?: string;
    allowNestedAgentMd?: boolean;
    acceptToml?: boolean;
    records: AgentRecord[];
    unopened?: DiscoverOptions["unopened"];
  },
): void {
  const pushEntry = (
    sourceFile: string,
    quarantineTarget: string,
    fallbackName: string,
    isToml: boolean,
  ): void => {
    const lstatTarget = fs.lstatSync(quarantineTarget, { throwIfNoEntry: false });
    if (!lstatTarget) return;
    const isSymlink = lstatTarget.isSymbolicLink();
    let symlinkTarget: string | undefined;
    if (isSymlink) {
      try {
        symlinkTarget = fs.readlinkSync(quarantineTarget);
      } catch {
        return;
      }
    }
    let bytes: Buffer;
    try {
      const fileStat = fs.statSync(sourceFile);
      if (!fileStat.isFile() || fileStat.size > MAX_SCAN_FILE_BYTES) return;
      bytes = fs.readFileSync(sourceFile);
    } catch {
      return;
    }

    const meta = isToml
      ? parseTomlPersonaMetadata(bytes, fallbackName)
      : parseMarkdownMetadata(bytes, fallbackName);
    const relPath = path.relative(opts.relativeBase, quarantineTarget).split(path.sep).join("/");
    const id = `${opts.rootId}:${opts.agentKind}:${relPath}`;
    const hash = sha256Buffer(bytes);

    const states: HarnessEntityState[] = opts.harnesses.map((harness) => {
      if (
        harness === "grok" &&
        opts.agentKind === "agent" &&
        (opts.rootId === "grok" || opts.rootId === "claude" || opts.rootId === "cursor")
      ) {
        if (unreadInLibrary(opts.grokConfigFile)) {
          return markAgentState({ harness, status: "read-only", canToggle: false, mode: "config", detail: "Packdeck could not read this agent’s settings." }, "RUNTIME_ERROR");
        }
        const disabled = opts.grokToggles[meta.name] === false;
        if (disabled && opts.stateError) {
          return markAgentState({
            harness,
            status: "read-only",
            canToggle: false,
            mode: "config",
            knownOff: true,
            detail: `Disabled in ~/.grok/config.toml; Packdeck cannot tell whether it switched this subagent off: ${opts.stateError}`,
          }, "RUNTIME_ERROR");
        }
        const byPackdeck = disabled && journalHasPointer(
          opts.state,
          opts.grokConfigFile,
          `toml-keyu:[subagents.toggle]/${encodeURIComponent(meta.name)}`,
          (wrote) => wrote !== undefined && tomlScalarParts(wrote).value === "false",
        );
        const status: EntityStateStatus = disabled
          ? byPackdeck
            ? "off-packdeck"
            : "off-external"
          : "on";
        return {
          harness,
          status,
          canToggle: true,
          mode: "config",
        };
      }
      return {
        harness,
        status: "on",
        canToggle: true,
        mode: "quarantine",
      };
    });

    opts.records.push({
      id,
      name: meta.name,
      agentKind: opts.agentKind,
      sourceKind: "installed",
      rootId: opts.rootId,
      packId: opts.packId,
      relativePath: relPath,
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.tools ? { tools: meta.tools } : {}),
      ...(meta.frontmatter ? { frontmatter: meta.frontmatter } : {}),
      sourceFile,
      originalPath: quarantineTarget,
      quarantineTarget,
      ...(isSymlink ? { isSymlink: true, ...(symlinkTarget ? { symlinkTarget } : {}) } : {}),
      harnesses: opts.harnesses,
      states,
      quarantined: false,
      sha256: hash,
      duplicateStatus: { status: "unique" },
    });
  };

  for (const entry of folderEntries(dir, opts.unopened)) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    // Every folder is asked, also one this list leaves out, because the duplicate check looks for an agent.md in it.
    reportClosedEntry(dir, entry, /\.(?:md|toml)$/i, opts.unopened);
    if (entry.name.startsWith(".")) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      if (opts.allowNestedAgentMd) {
        const nested = path.join(full, "agent.md");
        if (fs.existsSync(nested)) {
          pushEntry(nested, full, entry.name, false);
        }
      }
      continue;
    }
    if (!stat.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (opts.acceptToml && lower.endsWith(".toml")) {
      pushEntry(full, full, stemAgentName(entry.name), true);
    } else if (lower.endsWith(".md") && !opts.acceptToml) {
      pushEntry(full, full, stemAgentName(entry.name), false);
    } else if (opts.acceptToml && lower.endsWith(".md")) {
      pushEntry(full, full, stemAgentName(entry.name), false);
    }
  }
}

function scanCodexInlineAgents(configFile: string, records: AgentRecord[]): void {
  let text: string;
  try {
    text = readBoundedFile(configFile, MAX_SCAN_FILE_BYTES).toString("utf8");
  } catch {
    return;
  }
  const seen = new Set<string>();
  for (const header of tomlTableHeaders(text)) {
    const match = /^\[agents\.([^.\]]+)\]$/.exec(header);
    if (!match) continue;
    const rawName = match[1].replace(/^["']|["']$/g, "");
    if (!rawName || seen.has(rawName)) continue;
    seen.add(rawName);
    records.push({
      id: `codex:inline-agent:${rawName}`,
      name: rawName,
      agentKind: "agent",
      sourceKind: "installed",
      rootId: "codex",
      packId: "installed:codex",
      relativePath: "config.toml",
      sourceFile: configFile,
      harnesses: ["codex"],
      states: [
        {
          harness: "codex",
          status: "on",
          detail: "Defined inline in Codex config.toml",
          canToggle: false,
          mode: "read-only",
        },
      ],
      quarantined: false,
      sha256: createHash("sha256").update(`codex-inline:${rawName}`).digest("hex"),
      duplicateStatus: { status: "unique" },
    });
  }
}

export const LIBRARY_AGENT_HARNESSES: readonly HarnessId[] = ["claude", "antigravity", "grok"];

function scanLibraryAgents(home: string, records: AgentRecord[]): void {
  const packs = loadPacks(home);
  const inventory: Inventory = new Map();
  const allowPackageRunners = packageRunnersAllowed(home);
  for (const pack of packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    for (const parts of packParts(filesRoot, pack, inventory, { allowPackageRunners })) {
      for (const agent of parts.agents) {
        const meta = parseMarkdownMetadata(agent.bytes, stemAgentName(agent.name));
        const harnesses = [...LIBRARY_AGENT_HARNESSES];
        records.push({
          id: `library:${pack.id}:agent:${agent.name}`,
          name: meta.name,
          agentKind: "agent",
          sourceKind: "library",
          rootId: `library:${pack.id}`,
          packId: pack.id,
          partId: agent.name,
          relativePath: agent.file,
          ...(meta.description ? { description: meta.description } : {}),
          ...(meta.model ? { model: meta.model } : {}),
          ...(meta.tools ? { tools: meta.tools } : {}),
          ...(meta.frontmatter ? { frontmatter: meta.frontmatter } : {}),
          sourceFile: path.join(parts.root, agent.file),
          harnesses,
          states: harnesses.map((harness) => ({
            harness,
            status: "read-only",
            detail: "Library subagent; add or remove via profiles",
            canToggle: false,
            mode: "read-only",
          })),
          quarantined: false,
          sha256: sha256Buffer(agent.bytes),
          duplicateStatus: { status: "unique" },
        });
      }
    }
  }
}

function appendQuarantinedAgents(home: string, records: AgentRecord[]): void {
  const existingIds = new Set(records.map((item) => item.id));
  for (const entry of loadEntityQuarantine(home)) {
    if (entry.entityKind !== "agent") continue;
    if (existingIds.has(entry.id)) continue;
    const harnesses: HarnessId[] = entry.harnesses?.length
      ? [...entry.harnesses]
      : entry.harness
        ? [entry.harness]
        : ["claude"];
    const sourceFile = entry.isDirectory ? path.join(entry.originalPath, "agent.md") : entry.originalPath;
    records.push({
      id: entry.id,
      name: entry.name,
      agentKind: entry.metadata?.agentKind ?? "agent",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: entry.packId,
      relativePath: entry.relativePath,
      ...(entry.metadata?.description ? { description: entry.metadata.description } : {}),
      ...(entry.metadata?.model ? { model: entry.metadata.model } : {}),
      ...(entry.metadata?.tools ? { tools: entry.metadata.tools } : {}),
      sourceFile,
      originalPath: entry.originalPath,
      quarantineTarget: entry.originalPath,
      ...(entry.isSymlink ? { isSymlink: true, ...(entry.symlinkTarget ? { symlinkTarget: entry.symlinkTarget } : {}) } : {}),
      harnesses,
      states: harnesses.map((harness) => ({
        harness,
        status: "quarantined",
        detail: "Disabled via lossless quarantine",
        canToggle: true,
        mode: "quarantine",
      })),
      quarantined: true,
      sha256: entry.sha256,
      duplicateStatus: { status: "unique" },
    });
    existingIds.add(entry.id);
  }
}

function annotateAgentDuplicates(records: AgentRecord[]): void {
  const isActiveFor = (agent: AgentRecord, harness: HarnessId) =>
    agent.states.some((s) => s.harness === harness && s.status === "on");
  const activeInstalled = records.filter(
    (agent) => agent.sourceKind === "installed" && agent.states.some((s) => s.status === "on"),
  );

  // 1. Symlink aliases (different entries pointing to same real file).
  const byRealPath = new Map<string, AgentRecord[]>();
  for (const agent of activeInstalled) {
    const rp = safeRealPath(agent.sourceFile);
    if (!rp) continue;
    const key = normalizePath(rp);
    const list = byRealPath.get(key) ?? [];
    list.push(agent);
    byRealPath.set(key, list);
  }

  for (const agent of records) {
    agent.duplicateStatus = { status: "unique" };
    if (agent.sourceKind !== "installed" || !agent.states.some((s) => s.status === "on")) continue;

    const rp = safeRealPath(agent.sourceFile);
    const rpGroup = rp ? byRealPath.get(normalizePath(rp)) : undefined;
    if (rpGroup && rpGroup.length > 1) {
      const other = rpGroup.find((a) => a.id !== agent.id);
      agent.duplicateStatus = {
        status: "symlink-alias",
        harnesses: [...new Set(rpGroup.flatMap((a) => a.harnesses))],
        detail: other ? `Resolves to the same file as ${other.name} (${other.rootId})` : undefined,
      };
      continue;
    }

    // 2. Shadowed or active-duplicate per harness.
    const shadowedIn: HarnessId[] = [];
    let shadowWinner: AgentRecord | undefined;
    const dupIn: HarnessId[] = [];
    let dupOther: AgentRecord | undefined;

    for (const harness of agent.harnesses) {
      if (!isActiveFor(agent, harness)) continue;
      const order = AGENT_ROOTS[harness] ?? [];
      const myRank = order.indexOf(agent.rootId);
      for (const other of activeInstalled) {
        if (other.id === agent.id || !isActiveFor(other, harness)) continue;
        if (other.name.toLowerCase() === agent.name.toLowerCase()) {
          const otherRank = order.indexOf(other.rootId);
          if (otherRank >= 0 && (myRank < 0 || otherRank < myRank)) {
            if (!shadowedIn.includes(harness)) shadowedIn.push(harness);
            shadowWinner ??= other;
          } else if (otherRank === myRank) {
            if (!dupIn.includes(harness)) dupIn.push(harness);
            dupOther ??= other;
          }
        } else if (other.sha256 === agent.sha256) {
          if (!dupIn.includes(harness)) dupIn.push(harness);
          dupOther ??= other;
        }
      }
    }

    if (shadowedIn.length > 0 && shadowWinner) {
      agent.duplicateStatus = {
        status: "shadowed",
        harnesses: shadowedIn,
        detail: `Shadowed by ${shadowWinner.rootId} agent ${shadowWinner.name} in ${shadowedIn.join(", ")}`,
      };
    } else if (dupIn.length > 0 && dupOther) {
      agent.duplicateStatus = {
        status: "active-duplicate",
        harnesses: dupIn,
        detail: `Matches ${dupOther.name} (${dupOther.rootId}) in ${dupIn.join(", ")}`,
      };
    }
  }
}

// Regeneration leaves installed subagents where they are, so it can change their warnings only by turning off a setting
// that makes the Grok Build terminal read the subagents of Grok Build desktop (formerly Cursor). The warning is compared,
// not the load: a third copy can keep it as it was.
export function markRemovableAgentLoads(records: AgentRecord[], warnings: readonly DedupeWarning[]): void {
  if (!warnings.some(({ settings }) => settings?.includes("compat.cursor.agents"))) return;
  const after = records.map((agent) => agent.rootId === "cursor"
    ? { ...agent, harnesses: agent.harnesses.filter((id) => id !== "grok"), states: agent.states.filter(({ harness }) => harness !== "grok") }
    : { ...agent });
  annotateAgentDuplicates(after);
  records.forEach((agent, index) => {
    const now = agent.duplicateStatus;
    const then = after[index].duplicateStatus;
    if (now.status !== then.status || now.detail !== then.detail) agent.canDeduplicate = true;
  });
}

// Marks personal subagents that an active former Antigravity copy also loads, from the same duplicate report Home and
// Skills use. Joining on sourceFile instead of realpath avoids promoting unrelated symlink aliases or hiding shadows.
export function markAgentPluginDuplicates(records: AgentRecord[], overlaps: readonly DedupeOverlap[]): AgentRecord[] {
  const pluginOverlaps = overlaps.filter((overlap) =>
    overlap.harness === "antigravity" &&
    overlap.kind === "agent" &&
    overlap.classification === "active-duplicate" &&
    overlap.items.some((item) => item.sourceKind === "profile" && item.profileName === undefined),
  );
  if (pluginOverlaps.length === 0) return records;
  const byPath = new Map<string, DedupeOverlap[]>();
  for (const overlap of pluginOverlaps) {
    for (const item of overlap.items) {
      if (item.sourceKind !== "root") continue;
      const key = normalizePath(item.path);
      const list = byPath.get(key);
      if (list) list.push(overlap);
      else byPath.set(key, [overlap]);
    }
  }
  if (byPath.size === 0) return records;
  return records.map((agent) => {
    if (agent.sourceKind !== "installed") return agent;
    const matched = byPath.get(normalizePath(agent.sourceFile));
    if (!matched) return agent;
    const active = matched.filter((overlap) => agent.states.some((state) => state.harness === overlap.harness && state.status === "on"));
    if (active.length === 0) return agent;
    // Active duplicate outranks every other DuplicateStatus kind (unique, alias, inactive, standby, shadowed).
    const isAlreadyActive = agent.duplicateStatus.status === "active-duplicate";
    const harnesses = new Set<HarnessId>(isAlreadyActive ? (agent.duplicateStatus.harnesses ?? []) : []);
    const details = new Set<string>(isAlreadyActive && agent.duplicateStatus.detail ? [agent.duplicateStatus.detail] : []);
    for (const overlap of active) {
      harnesses.add(overlap.harness);
      if (overlap.detail) details.add(overlap.detail);
    }
    const detail = [...details].sort().join("; ");
    return {
      ...agent,
      duplicateStatus: {
        status: "active-duplicate",
        harnesses: [...harnesses].sort(),
        ...(detail ? { detail } : {}),
      },
    };
  });
}

// unopened hears of each folder of subagents, or folder inside one, that Packdeck cannot look inside.
export function scanAgents(homes: Homes, home: string, { unopened }: Pick<DiscoverOptions, "unopened"> = {}): AgentRecord[] {
  const records: AgentRecord[] = [];
  const { state, error: stateError } = readState(home);
  const { dirs, grokConfigFile, homeScope } = installedAgentDirs(homes);
  const grokToggles = readGrokSubagentTogglesFromFile(grokConfigFile, undefined, homeScope);
  const codexConfig = path.join(homes.codex, "config.toml");

  for (const spec of dirs) {
    scanAgentDir(spec.dir, {
      rootId: spec.rootId,
      packId: spec.packId,
      agentKind: spec.agentKind,
      relativeBase: spec.relativeBase,
      harnesses: spec.harnesses,
      grokConfigFile,
      grokToggles,
      state,
      stateError,
      allowNestedAgentMd: spec.allowNestedAgentMd,
      acceptToml: spec.acceptToml,
      records,
      unopened,
    });
    if (spec.rootId === "codex") {
      settingsRead(codexConfig, () => scanCodexInlineAgents(codexConfig, records), () => undefined);
    }
  }

  scanLibraryAgents(home, records);
  appendQuarantinedAgents(home, records);
  annotateAgentDuplicates(records);

  return records;
}

// A subagent whose switch for one agent would also switch it for these readers.
export interface SharedAgentSwitch {
  id: string;
  name: string;
  target: string;
  readers: HarnessId[];
}

export interface AgentToggleResult {
  agent: AgentRecord;
  undoHarness?: HarnessId;
  changed: boolean;
  // Set when nothing was switched, because the person has not been told of every agent the switch would reach.
  shared?: SharedAgentSwitch[];
  effects: string[];
  notices: string[];
  // The agents' own commands that writing the saved profiles ran.
  commands: ApplyReport["commands"];
}

export function toggleAgent(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  harness?: HarnessId,
  mode?: "named",
  told?: HarnessId[],
): AgentToggleResult {
  const untold = untoldAgents(home, options, [{ id, enabled, harness, told }]);
  if (untold) return { agent: untold.agents.find((item) => item.id === id)!, changed: false, effects: [], notices: [], commands: [], shared: untold.shared };
  const { moved, ...result } = switchAgent(home, options, id, enabled, harness, mode);
  const { effects, commands } = withProfiles(home, options, result.effects, moved ? [result.agent] : []);
  return { ...result, effects, commands };
}

// Publishes the saved profiles again after the files of these subagents moved, and adds what that says to the effects.
function withProfiles(home: string, options: ApplyOptions, effects: string[], moved: AgentRecord[]): { effects: string[]; commands: ApplyReport["commands"]; unwritten: string | null } {
  if (moved.length === 0) return { effects, commands: [], unwritten: null };
  const { report, unwritten } = applyAfterMove(home, options, moved.filter((agent) => agent.quarantined));
  return { effects: [...new Set([...effects, ...(report?.effects ?? []), ...(unwritten ? [unwritten] : [])])], commands: report?.commands ?? [], unwritten };
}

const agentStateErrorCodes = new WeakMap<HarnessEntityState, CliErrorCode>();

function markAgentState(state: HarnessEntityState, code: CliErrorCode): HarnessEntityState {
  agentStateErrorCodes.set(state, code);
  return state;
}

function agentTarget(agent: AgentRecord, harness?: HarnessId, named?: { enabled: boolean }) {
  if (agent.sourceKind === "library") {
    throw new PackdeckError(
      `library agent ${agent.name} (${agent.packId}) is controlled through profiles; use packdeck profile add/remove --agent`,
      "REFUSED",
    );
  }

  const targetState = harness
    ? agent.states.find((s) => s.harness === harness)
    : agent.states[0];
  if (!targetState) {
    throw new PackdeckError(`agent ${agent.id} does not apply to harness ${harness}`, "REFUSED");
  }
  if ((!targetState.canToggle || targetState.mode === "read-only") && !(named?.enabled && targetState.status === "on")) {
    throw new PackdeckError(
      targetState.detail ?? `agent ${agent.name} cannot be toggled for ${targetState.harness}`,
      agentStateErrorCodes.get(targetState) ?? "REFUSED",
    );
  }

  return targetState;
}

function agentMove(agent: AgentRecord): QuarantineEntityInput {
  return {
    entityKind: "agent",
    id: agent.id,
    harness: agent.harnesses[0],
    harnesses: [...agent.harnesses],
    rootId: agent.rootId,
    packId: agent.packId,
    relativePath: agent.relativePath,
    name: agent.name,
    targetPath: agent.quarantineTarget ?? agent.sourceFile,
    metadata: {
      agentKind: agent.agentKind,
      ...(agent.description ? { description: agent.description } : {}),
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.tools ? { tools: agent.tools } : {}),
    },
  };
}

function switchAgent(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
  harness?: HarnessId,
  // For a command, which must not switch a subagent for an agent it did not name.
  mode?: "named",
): Omit<AgentToggleResult, "commands"> & { moved: boolean } {
  const closed = leftOutSwitch(options.homes, id, harness);
  if (closed) throw new PackdeckError(`${couldNotOpen(closed)}, so it cannot switch ${leftOutItem(options.homes, id) ? "the subagents in it" : `subagents for ${agentName("grok")}`}`, closedFolderCliCode(closed));
  const agent = scanAgents(options.homes, home).find((item) => item.id === id);
  if (!agent) throw new PackdeckError(`no agent found with id ${id}`, "NOT_FOUND");
  const targetState = agentTarget(agent, harness);
  if (harness && mode === "named") {
    const shared = sharedAgentHarness(agentReaders(options.homes), agent, enabled, harness);
    if (shared) throw new PackdeckError(`${shared}; nothing was changed`, "REFUSED");
  }
  const allowRoots = options.allowRoots;
  let changed = false;
  let moved = false;
  let effects: string[] = [];
  const notices: string[] = [];

  if (targetState.mode === "config" && targetState.harness === "grok") {
    const res = editGrokSubagentToggles(home, options, [{ name: agent.name, enabled }]);
    changed = res.changed;
    effects = res.effects;
  } else if (targetState.mode === "quarantine") {
    if (enabled) {
      const qEntry = loadEntityQuarantine(home).find((item) => item.entityKind === "agent" && item.id === agent.id);
      if (!qEntry) {
        if (!agent.quarantined) return { agent, changed: false, effects: [], notices: [], moved };
        throw new PackdeckError(`quarantined agent record missing for ${agent.id}`, "NOT_FOUND");
      }
      restoreQuarantinedEntity(home, qEntry, allowRoots);
      changed = moved = true;
      effects = [...new Set(agent.harnesses.map(harnessReloadLine).filter((line): line is string => line !== null))];
    } else {
      if (agent.quarantined) {
        return { agent, changed: false, effects: [], notices: [], moved };
      }
      quarantineEntity(home, agentMove(agent), allowRoots);
      changed = moved = true;
      effects = [...new Set(agent.harnesses.map(harnessReloadLine).filter((line): line is string => line !== null))];
    }
  } else {
    throw new PackdeckError(`unsupported toggle mode ${targetState.mode} for agent ${agent.id}`);
  }

  const refreshed = scanAgents(options.homes, home).find((item) => item.id === id) ?? agent;
  // A quarantined Claude Code file can be returned from its Grok switch. Once live, that same switch
  // edits Grok settings, so only a reader whose switch still moves the file can reverse the move.
  const undoHarness = moved ? refreshed.states.find((state) => state.mode === "quarantine" && state.canToggle)?.harness : targetState.harness;
  return { agent: refreshed, changed, effects, notices, moved, undoHarness };
}

// told names the agents the person was shown this switch reaches. Without it, nobody is asked.
export type AgentSwitch = { id: string; enabled: boolean; harness?: HarnessId; told?: HarnessId[] };

// Every subagent here that a switch for one agent would change for others too, once any of them reaches an agent the
// person was not told of, so that one question covers the whole selection. leftOut are those in a folder Packdeck cannot
// open, which the switch skips. Null when the switch can go ahead.
function untoldAgents(home: string, options: ApplyOptions, items: AgentSwitch[]): { agents: AgentRecord[]; shared: SharedAgentSwitch[]; leftOut: HookLeftOut[] } | null {
  if (!items.some((item) => item.harness && item.told)) return null;
  const agents = scanAgents(options.homes, home);
  const readBy = agentReaders(options.homes);
  let untold = false;
  const leftOut: HookLeftOut[] = [];
  const shared = items.flatMap(({ id, enabled, harness, told }): SharedAgentSwitch[] => {
    const closed = leftOutSwitch(options.homes, id, harness);
    if (closed) {
      leftOut.push({ id, harness, why: couldNotOpen(closed) });
      return [];
    }
    const agent = agents.find((item) => item.id === id);
    if (!harness || !told || !agent?.states.some((state) => state.harness === harness)) return [];
    const readers = sharedAgentReaders(readBy, agent, enabled, harness);
    if (!readers.length) return [];
    untold ||= readers.some((reader) => !told.includes(reader));
    return [{ id, name: agent.name, target: agent.quarantineTarget ?? agent.sourceFile, readers }];
  });
  return untold ? { agents, shared, leftOut } : null;
}

// Unlike a selection in the app, a command names every id it expects the exit status to cover. Check them
// under the write lock, including the copies that would move, before switching even the first one.
function switchNamedAgents(home: string, options: ApplyOptions, items: AgentSwitch[]) {
  const agents = scanAgents(options.homes, home);
  const moves: Array<{ agent: AgentRecord; enabled: boolean; run: SwitchStep["run"] }> = [];
  const native: Array<{ agent: AgentRecord; enabled: boolean }> = [];
  const reasons: string[] = [];
  const codes: Array<CliErrorCode | undefined> = [];
  const { allowRoots } = options;
  const readBy = items.some((item) => item.harness) ? agentReaders(options.homes) : [];
  const grokConfig = grokConfigFile(options);
  let grokText: string | undefined;
  for (const { id, enabled, harness } of new Map(items.map((item) => [item.id, item])).values()) {
    const closed = leftOutSwitch(options.homes, id, harness);
    if (closed) {
      reasons.push(`${id} cannot be switched${harness ? ` for ${harness}` : ""}: ${couldNotOpen(closed)}`);
      codes.push(closedFolderCliCode(closed));
      continue;
    }
    const agent = agents.find((item) => item.id === id);
    if (!agent) {
      reasons.push(`no agent found with id ${id}`);
      codes.push("NOT_FOUND");
      continue;
    }
    if (agent.sourceKind !== "library" && !agent.states.some((state) => !harness || state.harness === harness)) {
      reasons.push(harness ? `${id} is not loaded by ${harness}` : `no agent Packdeck found on this computer reads ${id}`);
      codes.push("REFUSED");
      continue;
    }
    try {
      const targetState = agentTarget(agent, harness, { enabled });
      const shared = harness && sharedAgentHarness(readBy, agent, enabled, harness);
      if (shared) {
        reasons.push(shared);
        codes.push("REFUSED");
        continue;
      }
      if (targetState.mode === "quarantine") {
        const run = checkedMove(home, agentMove(agent), { enabled, quarantined: agent.quarantined }, allowRoots);
        if (run) moves.push({ agent, enabled, run });
      } else if (targetState.mode === "config" && targetState.harness === "grok") {
        // The scan shows a subagent as on when it could not read these settings, so read them before an id
        // counts as already switched. Only an id that needs a write needs them to be writable.
        grokText ??= fs.statSync(grokConfig, { throwIfNoEntry: false }) ? fs.readFileSync(grokConfig, "utf8") : "";
        if (enabled === (targetState.status === "on")) continue;
        const place = settingsPlace(grokConfig, allowRoots);
        checkGrokSubagentToggle(agent.name, grokText);
        assertPlainWritableSettingsTarget(place, fs.lstatSync(place, { throwIfNoEntry: false }));
        native.push({ agent, enabled });
      } else if (!(enabled && targetState.status === "on")) {
        throw new PackdeckError(`unsupported toggle mode ${targetState.mode}`, "REFUSED");
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reasons.push(`${id} cannot be switched${harness ? ` for ${harness}` : ""}: ${reason}`);
      codes.push(cliCodeOf(error) ?? "RUNTIME_ERROR");
    }
  }
  if (reasons.length) throw new PackdeckError(nothingSwitched(reasons), combineCliErrorCodes(codes));

  // The settings go last, since their own write undoes itself. Profiles are published only after both parts succeed.
  const effects = new Set(moves.flatMap(({ agent }) => agent.harnesses.map(harnessReloadLine)).filter((line) => line !== null));
  runAllOrNone([
    ...moves.map(({ agent, run }) => ({ id: agent.id, run })),
    ...(native.length ? [{
      id: native.map(({ agent }) => agent.id).join(", "),
      run: () => {
        const result = editGrokSubagentToggles(home, options, native.map(({ agent, enabled }) => ({ name: agent.name, enabled })));
        for (const line of result.effects) effects.add(line);
      },
    }] : []),
  ]);
  const moved = moves.map(({ agent, enabled }) => ({ ...agent, quarantined: !enabled }));
  const result = withProfiles(home, options, [...effects], moved);
  return { agents: scanAgents(options.homes, home), changed: moves.length + native.length > 0, effects: result.effects, notices: [], commands: result.commands };
}

export function toggleAgentsMany(
  home: string,
  options: ApplyOptions,
  items: AgentSwitch[],
  mode?: "named",
): { agents: AgentRecord[]; changed: boolean; changedTargets?: AgentSwitch[]; effects: string[]; notices: string[]; commands: ApplyReport["commands"]; shared?: SharedAgentSwitch[]; leftOut?: HookLeftOut[] } {
  if (mode === "named") return switchNamedAgents(home, options, items);
  const untold = untoldAgents(home, options, items);
  if (untold) return { ...untold, changed: false, effects: [], notices: [], commands: [] };
  const done: ReturnType<typeof switchAgent>[] = [];
  const settle = () => {
    const effects = [...new Set(done.flatMap((item) => item.effects))];
    // Each subagent as this batch left it, since one may be named twice.
    const last = new Map(done.filter((item) => item.moved).map((item) => [item.agent.id, item.agent]));
    return withProfiles(home, options, effects, [...last.values()]);
  };
  const open = items.filter((item) => !leftOutSwitch(options.homes, item.id, item.harness));
  const switched = open.length ? open : items;
  try {
    for (const item of switched) done.push(switchAgent(home, options, item.id, item.enabled, item.harness));
  } catch (error) {
    // The subagents switched before this one stay switched, so the profiles must match them.
    const { unwritten } = settle();
    if (unwritten && error instanceof Error) error.message += `; ${unwritten}`;
    throw error;
  }
  const { effects, commands } = settle();
  return {
    agents: scanAgents(options.homes, home),
    changed: done.some((item) => item.changed),
    changedTargets: done.flatMap(({ changed, undoHarness }, index) => changed && undoHarness ? [{ id: switched[index].id, enabled: switched[index].enabled, harness: undoHarness }] : []),
    effects,
    notices: [...new Set(done.flatMap((item) => item.notices))],
    commands,
  };
}

export interface AgentSourceRead {
  agent: AgentRecord;
  content: string;
  frontmatter?: Record<string, unknown>;
  body: string;
}

export function readAgentSource(homes: Homes, home: string, id: string, unopened?: DiscoverOptions["unopened"]): AgentSourceRead {
  const agent = scanAgents(homes, home, { unopened }).find((item) => item.id === id);
  if (!agent) throw new PackdeckError(`no agent found with id ${id}`, "NOT_FOUND");

  const allowRoots = [
    ...entityAllowRoots(homes),
    path.join(home, "disabled"),
    path.join(home, "library"),
  ];

  let targetFile = agent.sourceFile;
  if (agent.quarantined) {
    const q = loadEntityQuarantine(home).find((item) => item.entityKind === "agent" && item.id === id);
    if (!q) throw new PackdeckError(`quarantined agent record missing for ${id}`, "NOT_FOUND");
    if (q.isSymlink) {
      if (!q.symlinkTarget) throw new PackdeckError(`quarantined symlink agent ${id} is missing its target`, "REFUSED");
      targetFile = spellOut(path.dirname(q.originalPath), q.isDirectory ? `${q.symlinkTarget}${path.sep}agent.md` : q.symlinkTarget);
    } else {
      targetFile = q.isDirectory ? path.join(q.quarantinePath, "agent.md") : q.quarantinePath;
    }
  }

  const resolved = safeRealPath(targetFile);
  if (!resolved || !insideRoot(resolved, allowRoots)) {
    throw new PackdeckError(`refusing to read agent source outside allowed folders: ${targetFile}`, "REFUSED");
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size > SOURCE_LIMITS.bytes) {
    throw new PackdeckError(`agent source is unreadable or exceeds size limit: ${targetFile}`);
  }
  const content = fs.readFileSync(resolved, "utf8");
  const body = agent.agentKind === "persona" || targetFile.toLowerCase().endsWith(".toml")
    ? content
    : stripFrontMatterBody(content);
  return {
    agent,
    content,
    ...(agent.frontmatter ? { frontmatter: agent.frontmatter } : {}),
    body,
  };
}
