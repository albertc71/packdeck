import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyAfterMove, checkGrokSubagentToggle, editGrokSubagentToggles, grokConfigFile, settingsPlace, type ApplyOptions } from "./apply.ts";
import { folderEntries, reportClosedEntry } from "./closed-folders.ts";
import {
  AGENT_ROOTS,
  readGrokCompatState,
  readGrokSubagentTogglesFromFile,
  SKIP_DIRS,
} from "./dedupe.ts";
import { frontMatterText, readFrontMatter, SKILL_MD_BYTES } from "./front-matter.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { normalizePath } from "./harness-state.ts";
import { isOpenFolder, sharedFolderAgents } from "./harnesses.ts";
import { entityAllowRoots, insideRoot, packFilesRoot, readBoundedFile, resolveHarnessHomes } from "./paths.ts";
import { packParts, SOURCE_LIMITS, type Inventory } from "./plugin-parts.ts";
import { writeDigest } from "./plugin-writes.ts";
import { checkEntityQuarantine, checkEntityRestore, quarantineEntity, restoreQuarantinedEntity, type QuarantineEntityInput } from "./quarantine.ts";
import { assertPlainWritableSettingsTarget } from "./settings-access.ts";
import type { DiscoverOptions } from "./skills.ts";
import { loadEntityQuarantine, loadPacks, loadState, nothingSwitched, packageRunnersAllowed, PackdeckError, settingsRead, unreadInLibrary } from "./store.ts";
import { readTomlTopLevel, tomlTableHeaders } from "./toml-edit.ts";
import type {
  AgentKind,
  AgentRecord,
  ApplyReport,
  EntityQuarantineEntry,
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
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function harnessReloadLine(harness: HarnessId): string | null {
  const spec = HARNESSES.find((item) => item.id === harness);
  return spec ? reloadLine(spec) : null;
}

function journalHasPointer(state: StateFile, filePath: string, pointer: string): boolean {
  const target = normalizePath(filePath);
  for (const book of Object.values(state.files)) {
    if (normalizePath(book.path) !== target) continue;
    if (book.entries.some((entry) => entry.pointer === pointer)) return true;
  }
  return false;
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
          return { harness, status: "read-only", canToggle: false, mode: "config", detail: "Packdeck could not read this agent’s settings." };
        }
        const disabled = opts.grokToggles[meta.name] === false;
        const byPackdeck = disabled && journalHasPointer(
          opts.state,
          opts.grokConfigFile,
          `toml-keyu:[subagents.toggle]/${encodeURIComponent(meta.name)}`,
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

// unopened hears of each folder of subagents, or folder inside one, that Packdeck cannot look inside.
export function scanAgents(homes: Homes, home: string, { unopened }: Pick<DiscoverOptions, "unopened"> = {}): AgentRecord[] {
  const records: AgentRecord[] = [];
  const resolved = resolveHarnessHomes(homes);
  const state = loadState(home);
  const grokConfigFile = path.join(homes.grok, "config.toml");
  const homeScope = homes.userHome ?? "";
  const grokToggles = readGrokSubagentTogglesFromFile(grokConfigFile, undefined, homeScope);
  const grokCompat = readGrokCompatState(grokConfigFile, undefined, homeScope);
  const grokExists = isOpenFolder(homes.grok);

  // Grok 2.0.15 still discovers ~/.claude/agents even when compat.claude.agents is false.
  const claudeHarnesses: HarnessId[] = grokExists ? ["claude", "grok"] : ["claude"];
  scanAgentDir(path.join(homes.claude, "agents"), {
    rootId: "claude",
    packId: "installed:claude",
    agentKind: "agent",
    relativeBase: homes.claude,
    harnesses: claudeHarnesses,
    grokConfigFile,
    grokToggles,
    state,
    records,
    unopened,
  });

  scanAgentDir(path.join(homes.grok, "agents"), {
    rootId: "grok",
    packId: "installed:grok",
    agentKind: "agent",
    relativeBase: homes.grok,
    harnesses: ["grok"],
    grokConfigFile,
    grokToggles,
    state,
    records,
    unopened,
  });
  scanAgentDir(path.join(homes.grok, "personas"), {
    rootId: "grok",
    packId: "installed:grok",
    agentKind: "persona",
    relativeBase: homes.grok,
    harnesses: ["grok"],
    grokConfigFile,
    grokToggles,
    state,
    acceptToml: true,
    records,
    unopened,
  });

  scanAgentDir(path.join(homes.codex, "agents"), {
    rootId: "codex",
    packId: "installed:codex",
    agentKind: "agent",
    relativeBase: homes.codex,
    harnesses: ["codex"],
    grokConfigFile,
    grokToggles,
    state,
    acceptToml: true,
    records,
    unopened,
  });
  const codexConfig = path.join(homes.codex, "config.toml");
  settingsRead(codexConfig, () => scanCodexInlineAgents(codexConfig, records), () => undefined);

  scanAgentDir(path.join(homes.gemini, "agents"), {
    rootId: "gemini",
    packId: "installed:gemini",
    agentKind: "agent",
    relativeBase: homes.gemini,
    harnesses: ["antigravity"],
    grokConfigFile,
    grokToggles,
    state,
    allowNestedAgentMd: true,
    records,
    unopened,
  });

  scanAgentDir(path.join(resolved.pi, "agents"), {
    rootId: "pi",
    packId: "installed:pi",
    agentKind: "agent",
    relativeBase: resolved.pi,
    harnesses: ["pi"],
    grokConfigFile,
    grokToggles,
    state,
    records,
    unopened,
  });

  scanAgentDir(path.join(resolved.copilot, "agents"), {
    rootId: "copilot",
    packId: "installed:copilot",
    agentKind: "agent",
    relativeBase: resolved.copilot,
    harnesses: ["copilot"],
    grokConfigFile,
    grokToggles,
    state,
    records,
    unopened,
  });

  for (const [rootId, dir] of [
    ["kimi", resolved.kimi],
    ["kimi-code", resolved.kimiCode],
  ] as const) {
    scanAgentDir(path.join(dir, "agents"), {
      rootId,
      packId: `installed:${rootId}`,
      agentKind: "agent",
      relativeBase: dir,
      harnesses: ["kimi"],
      grokConfigFile,
      grokToggles,
      state,
      records,
      unopened,
    });
  }

  for (const sub of ["agents", "agent"]) {
    scanAgentDir(path.join(resolved.opencode, sub), {
      rootId: "opencode",
      packId: "installed:opencode",
      agentKind: "agent",
      relativeBase: resolved.opencode,
      harnesses: ["opencode"],
      grokConfigFile,
      grokToggles,
      state,
      records,
      unopened,
    });
  }

  const cursorHarnesses: HarnessId[] = grokExists && grokCompat.cursor.agents ? ["cursor", "grok"] : ["cursor"];
  scanAgentDir(path.join(resolved.cursor, "agents"), {
    rootId: "cursor",
    packId: "installed:cursor",
    agentKind: "agent",
    relativeBase: resolved.cursor,
    harnesses: cursorHarnesses,
    grokConfigFile,
    grokToggles,
    state,
    records,
    unopened,
  });

  const sharedHarnesses = sharedFolderAgents(homes);
  scanAgentDir(path.join(resolved.agents, "agents"), {
    rootId: "agents",
    packId: "installed:agents",
    agentKind: "agent",
    relativeBase: resolved.agents,
    harnesses: sharedHarnesses,
    grokConfigFile,
    grokToggles,
    state,
    allowNestedAgentMd: true,
    records,
    unopened,
  });

  scanLibraryAgents(home, records);
  appendQuarantinedAgents(home, records);
  annotateAgentDuplicates(records);

  return records;
}

export interface AgentToggleResult {
  agent: AgentRecord;
  changed: boolean;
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
): AgentToggleResult {
  const { moved, ...result } = switchAgent(home, options, id, enabled, harness);
  const { effects, commands } = withProfiles(home, options, result.effects, moved ? [result.agent] : []);
  return { ...result, effects, commands };
}

// Publishes the saved profiles again after the files of these subagents moved, and adds what that says to the effects.
function withProfiles(home: string, options: ApplyOptions, effects: string[], moved: AgentRecord[]): { effects: string[]; commands: ApplyReport["commands"]; unwritten: string | null } {
  if (moved.length === 0) return { effects, commands: [], unwritten: null };
  const { report, unwritten } = applyAfterMove(home, options, moved.filter((agent) => agent.quarantined));
  return { effects: [...new Set([...effects, ...(report?.effects ?? []), ...(unwritten ? [unwritten] : [])])], commands: report?.commands ?? [], unwritten };
}

function agentTarget(agent: AgentRecord, harness?: HarnessId, named?: { enabled: boolean }) {
  if (agent.sourceKind === "library") {
    throw new PackdeckError(
      `library agent ${agent.name} (${agent.packId}) is controlled through profiles; use packdeck profile add/remove --agent`,
    );
  }

  const targetState = harness
    ? agent.states.find((s) => s.harness === harness)
    : agent.states[0];
  if (!targetState) {
    throw new PackdeckError(`agent ${agent.id} does not apply to harness ${harness}`);
  }
  if ((!targetState.canToggle || targetState.mode === "read-only") && !(named?.enabled && targetState.status === "on")) {
    throw new PackdeckError(
      targetState.detail ?? `agent ${agent.name} cannot be toggled for ${targetState.harness}`,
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
): Omit<AgentToggleResult, "commands"> & { moved: boolean } {
  const agent = scanAgents(options.homes, home).find((item) => item.id === id);
  if (!agent) throw new PackdeckError(`no agent found with id ${id}`);
  const targetState = agentTarget(agent, harness);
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
        throw new PackdeckError(`quarantined agent record missing for ${agent.id}`);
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
  return { agent: refreshed, changed, effects, notices, moved };
}

type AgentSwitch = { id: string; enabled: boolean; harness?: HarnessId };
type AgentMove = { agent: AgentRecord } & (
  | { enabled: true; entry: EntityQuarantineEntry }
  | { enabled: false; confirm: () => void; link?: string }
);

// Keep the exact record for the inverse move. A fresh scan could pick up a different subagent at the same path.
function moveWithUndo(home: string, move: AgentMove, allowRoots: string[]) {
  if (!move.enabled) {
    move.confirm();
    const entry = quarantineEntity(home, agentMove(move.agent), allowRoots);
    // The saved record resolves a relative link for Restore. An undo must put back its original spelling.
    const original = entry.isSymlink && move.link ? { ...entry, symlinkTarget: move.link } : entry;
    return () => restoreQuarantinedEntity(home, original, allowRoots);
  }
  const { entry } = move;
  const digest = entry.isSymlink ? undefined : writeDigest(entry.quarantinePath);
  restoreQuarantinedEntity(home, entry, allowRoots);
  return () => {
    const file = entry.originalPath;
    // Windows gives a folder link back with a separator added to its target, so compare where the links lead.
    const leads = (target = "") => path.resolve(path.dirname(file), target);
    if (entry.isSymlink ? leads(fs.readlinkSync(file)) !== leads(entry.symlinkTarget) : writeDigest(file) !== digest) {
      throw new PackdeckError(`${file} changed after restore`);
    }
    quarantineEntity(home, { ...entry, targetPath: file }, allowRoots);
  };
}

// Unlike a selection in the app, a command names every id it expects the exit status to cover. Check them
// under the write lock, including the copies that would move, before switching even the first one.
function switchNamedAgents(home: string, options: ApplyOptions, items: AgentSwitch[]) {
  const agents = scanAgents(options.homes, home);
  const saved = loadEntityQuarantine(home).filter((entry) => entry.entityKind === "agent");
  const moves: AgentMove[] = [];
  const native: Array<{ agent: AgentRecord; enabled: boolean }> = [];
  const reasons: string[] = [];
  const { allowRoots } = options;
  const grokConfig = grokConfigFile(options);
  let grokText: string | undefined;
  for (const { id, enabled, harness } of new Map(items.map((item) => [item.id, item])).values()) {
    const agent = agents.find((item) => item.id === id);
    if (!agent) {
      reasons.push(`no agent found with id ${id}`);
      continue;
    }
    if (agent.sourceKind !== "library" && !agent.states.some((state) => !harness || state.harness === harness)) {
      reasons.push(harness ? `${id} is not loaded by ${harness}` : `no agent Packdeck found on this computer reads ${id}`);
      continue;
    }
    try {
      const targetState = agentTarget(agent, harness, { enabled });
      if (targetState.mode === "quarantine") {
        const held = saved.find((entry) => entry.id === id);
        if (enabled) {
          if (!held && agent.quarantined) throw new PackdeckError("quarantined agent record missing");
          if (!held) continue;
          checkEntityRestore(held, allowRoots);
          moves.push({ agent, entry: held, enabled });
        } else if (!agent.quarantined) {
          if (held) throw new PackdeckError("another copy is already switched off");
          const { confirmTarget, rawLink } = checkEntityQuarantine(home, agentMove(agent), allowRoots);
          moves.push({ agent, enabled, confirm: confirmTarget, link: rawLink });
        }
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
        throw new PackdeckError(`unsupported toggle mode ${targetState.mode}`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      reasons.push(`${id} cannot be switched${harness ? ` for ${harness}` : ""}: ${reason}`);
    }
  }
  if (reasons.length) throw new PackdeckError(nothingSwitched(reasons));

  // A write can still fail after the checks. Keep the file moves reversible until the native edits are
  // written, and publish profiles only after both parts succeed.
  const undo: Array<{ id: string; run: () => void }> = [];
  const effects = new Set<string>();
  let current = "";
  try {
    for (const move of moves) {
      current = move.agent.id;
      undo.push({ id: current, run: moveWithUndo(home, move, allowRoots) });
      for (const harness of move.agent.harnesses) {
        const line = harnessReloadLine(harness);
        if (line) effects.add(line);
      }
    }
    if (native.length) {
      current = native.map(({ agent }) => agent.id).join(", ");
      const result = editGrokSubagentToggles(home, options, native.map(({ agent, enabled }) => ({ name: agent.name, enabled })));
      for (const line of result.effects) effects.add(line);
    }
  } catch (error) {
    const reason = `${current} cannot be switched: ${error instanceof Error ? error.message : String(error)}`;
    const left: string[] = [];
    for (const { id, run } of undo.reverse()) {
      try {
        run();
      } catch (failure) {
        left.push(`${id} could not be put back: ${failure instanceof Error ? failure.message : String(failure)}`);
      }
    }
    // A move can report that a copy or a switch record remains. Do not promise that nothing moved in that case.
    throw new PackdeckError([reason, ...left].join("; "), { cause: error });
  }
  const moved = moves.map(({ agent, enabled }) => ({ ...agent, quarantined: !enabled }));
  const result = withProfiles(home, options, [...effects], moved);
  return { agents: scanAgents(options.homes, home), changed: moves.length + native.length > 0, effects: result.effects, notices: [], commands: result.commands };
}

export function toggleAgentsMany(
  home: string,
  options: ApplyOptions,
  items: AgentSwitch[],
  mode?: "named",
): { agents: AgentRecord[]; changed: boolean; effects: string[]; notices: string[]; commands: ApplyReport["commands"] } {
  if (mode === "named") return switchNamedAgents(home, options, items);
  const done: ReturnType<typeof switchAgent>[] = [];
  const settle = () => {
    const effects = [...new Set(done.flatMap((item) => item.effects))];
    // Each subagent as this batch left it, since one may be named twice.
    const last = new Map(done.filter((item) => item.moved).map((item) => [item.agent.id, item.agent]));
    return withProfiles(home, options, effects, [...last.values()]);
  };
  try {
    for (const item of items) done.push(switchAgent(home, options, item.id, item.enabled, item.harness));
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

export function readAgentSource(homes: Homes, home: string, id: string): AgentSourceRead {
  const agent = scanAgents(homes, home).find((item) => item.id === id);
  if (!agent) throw new PackdeckError(`no agent found with id ${id}`);

  const allowRoots = [
    ...entityAllowRoots(homes),
    path.join(home, "disabled"),
    path.join(home, "library"),
  ];

  let targetFile = agent.sourceFile;
  if (agent.quarantined) {
    const q = loadEntityQuarantine(home).find((item) => item.entityKind === "agent" && item.id === id);
    if (!q) throw new PackdeckError(`quarantined agent record missing for ${id}`);
    if (q.isSymlink) {
      if (!q.symlinkTarget) throw new PackdeckError(`quarantined symlink agent ${id} is missing its target`);
      const targetBase = path.isAbsolute(q.symlinkTarget)
        ? q.symlinkTarget
        : path.resolve(path.dirname(q.originalPath), q.symlinkTarget);
      targetFile = q.isDirectory ? path.join(targetBase, "agent.md") : targetBase;
    } else {
      targetFile = q.isDirectory ? path.join(q.quarantinePath, "agent.md") : q.quarantinePath;
    }
  }

  const resolved = safeRealPath(targetFile);
  if (!resolved || !insideRoot(resolved, allowRoots)) {
    throw new PackdeckError(`refusing to read agent source outside allowed folders: ${targetFile}`);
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
