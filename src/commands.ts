import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ApplyOptions } from "./apply.ts";
import { PACKDECK_WRITES } from "./compatibility.ts";
import { frontMatterText } from "./front-matter.ts";
import { HARNESSES, reloadLine } from "./harness-registry.ts";
import { buildInstalledInventory } from "./harness-state.ts";
import { entityAllowRoots, harnessesForRoot, packFilesRoot, resolveHarnessHomes, resolveInstalledCommandFile, routeLeaf } from "./paths.ts";
import { packParts, type Inventory } from "./plugin-parts.ts";
import { quarantineEntity, restoreQuarantinedEntity } from "./quarantine.ts";
import { isWholePackMember, loadEntityQuarantine, loadPacks, loadProfiles, PackdeckError } from "./store.ts";
import type {
  CommandSkillCollision,
  HarnessEntityState,
  HarnessId,
  Homes,
  SlashCommandRecord,
} from "./types.ts";

const MAX_COMMAND_BYTES = 1024 * 1024;

function sha256Buffer(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function harnessReloadLine(harness: HarnessId): string | null {
  const spec = HARNESSES.find((item) => item.id === harness);
  return spec ? reloadLine(spec) : null;
}

function safeRealPath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function libraryCommandId(packId: string, root: string, fileName: string): string {
  const cleanRoot = root.replaceAll("\\", "/") || ".";
  const cleanFile = fileName.replaceAll("\\", "/");
  return `library:${packId}:${cleanRoot}:${cleanFile}`;
}

interface CommandRootSpec {
  rootId: string;
  packId: string;
  harness: HarnessId;
  folder: string;
  relativeBase: string;
  deprecated?: boolean;
}

function commandRoots(homes: Homes): CommandRootSpec[] {
  const resolved = resolveHarnessHomes(homes);
  return [
    { rootId: "claude", packId: "installed:claude", harness: "claude", folder: path.join(resolved.claude, "commands"), relativeBase: resolved.claude },
    { rootId: "grok", packId: "installed:grok", harness: "grok", folder: path.join(resolved.grok, "commands"), relativeBase: resolved.grok },
    { rootId: "cursor", packId: "installed:cursor", harness: "cursor", folder: path.join(resolved.cursor, "commands"), relativeBase: resolved.cursor },
    { rootId: "codex", packId: "installed:codex", harness: "codex", folder: path.join(resolved.codex, "prompts"), relativeBase: resolved.codex, deprecated: true },
    { rootId: "pi", packId: "installed:pi", harness: "pi", folder: path.join(resolved.pi, "prompts"), relativeBase: resolved.pi },
    { rootId: "opencode", packId: "installed:opencode", harness: "opencode", folder: path.join(resolved.opencode, "commands"), relativeBase: resolved.opencode },
  ];
}

function extractDescription(text: string): string | undefined {
  const fm = frontMatterText(text, "description");
  if (fm && fm.trim()) return fm.trim();
  const clean = text.replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/);
  const end = lines[0]?.trim() === "---" ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/.test(line)) : -1;
  const body = end > 0 ? lines.slice(end + 1) : lines;
  const first = body.map((line) => line.replace(/^#+\s*/, "").trim()).find(Boolean);
  return first ? first.slice(0, 180) : undefined;
}

function commandDisplayName(relUnderCommands: string): { name: string; slashName: string } {
  const noExt = relUnderCommands.replace(/\.md$/i, "").replaceAll("\\", "/");
  const segments = noExt.split("/").filter(Boolean);
  const name = segments.join("/");
  const slashName = `/${segments.join(":")}`;
  return { name, slashName };
}

function canonicalCollisionKeys(commandName: string): string[] {
  const lower = commandName.toLowerCase();
  const leaf = lower.split("/").at(-1) ?? lower;
  const flat = lower.replaceAll("/", "-");
  return [...new Set([lower, leaf, flat])];
}

function walkCommandFiles(dir: string, base: string, out: Array<{ full: string; rel: string; isSymlink: boolean; symlinkTarget?: string }>): void {
  const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) {
      let target: string | undefined;
      try {
        target = fs.readlinkSync(full);
      } catch {
        target = undefined;
      }
      if (entry.name.toLowerCase().endsWith(".md")) {
        out.push({ full, rel: path.relative(base, full).split(path.sep).join("/"), isSymlink: true, symlinkTarget: target });
      }
      continue;
    }
    if (stat.isDirectory()) {
      walkCommandFiles(full, base, out);
      continue;
    }
    if (stat.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push({ full, rel: path.relative(base, full).split(path.sep).join("/"), isSymlink: false });
    }
  }
}

function collectSkillsForCollisions(homes: Homes, home: string): Array<{ name: string; packId: string; harnesses: HarnessId[] }> {
  const out: Array<{ name: string; packId: string; harnesses: HarnessId[] }> = [];
  const packs = loadPacks(home);
  const installedSkills = packs.filter((p) => p.id.startsWith("installed:")).flatMap((p) => p.skills);
  try {
    const installed = buildInstalledInventory(homes, home, installedSkills);
    for (const skill of installed) {
      out.push({ name: skill.name, packId: skill.packId, harnesses: skill.harnesses });
    }
  } catch {
    for (const skill of installedSkills) {
      const rootId = skill.rootId ?? skill.packId.slice("installed:".length);
      out.push({ name: skill.name, packId: skill.packId, harnesses: skill.harnesses ?? harnessesForRoot(rootId) });
    }
  }
  for (const pack of packs) {
    if (pack.id.startsWith("installed:")) continue;
    for (const skill of pack.skills) {
      out.push({ name: skill.name, packId: pack.id, harnesses: ["claude", "codex", "grok", "antigravity"] });
    }
  }
  return out;
}

function assignDuplicateAndCollisionStatuses(commands: SlashCommandRecord[], homes: Homes, home: string): void {
  const byName = new Map<string, SlashCommandRecord[]>();
  for (const cmd of commands) {
    const key = cmd.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(cmd);
    byName.set(key, list);
  }
  for (const group of byName.values()) {
    if (group.length < 2) continue;
    const realPaths = group.map((item) => (item.sourceKind === "installed" && !item.isSymlink ? safeRealPath(item.sourceFile) : null));
    for (let i = 0; i < group.length; i++) {
      const current = group[i];
      const others = group.filter((_, idx) => idx !== i);
      const sameReal =
        realPaths[i] !== null &&
        others.some((other) => other.sourceKind === "installed" && !other.isSymlink && safeRealPath(other.sourceFile) === realPaths[i] && other.rootId !== current.rootId);
      const overlapping = [...new Set(others.flatMap((o) => o.harnesses.filter((h) => current.harnesses.includes(h))))];
      const activeBoth = !current.quarantined && others.some((o) => !o.quarantined);
      if (sameReal || current.isSymlink) {
        current.duplicateStatus = {
          status: "symlink-alias",
          harnesses: overlapping,
          detail: `Also reached through a symbolic link (${others.map((o) => o.relativePath).join(", ")})`,
        };
      } else if (activeBoth && overlapping.length > 0) {
        current.duplicateStatus = {
          status: "active-duplicate",
          harnesses: overlapping,
          detail: `Duplicate command across overlapping agents (${others.map((o) => `${o.packId}: ${o.slashName}`).join("; ")})`,
        };
      } else {
        current.duplicateStatus = {
          status: "shadowed",
          harnesses: [...new Set(others.flatMap((o) => o.harnesses))],
          detail: `Same command name also appears in ${others.map((o) => `${o.packId} (${o.relativePath})`).join(", ")}`,
        };
      }
    }
  }

  const skills = collectSkillsForCollisions(homes, home);
  const skillsByKey = new Map<string, Array<{ name: string; packId: string; harnesses: HarnessId[] }>>();
  for (const skill of skills) {
    const k = skill.name.toLowerCase();
    const list = skillsByKey.get(k) ?? [];
    list.push(skill);
    skillsByKey.set(k, list);
  }
  for (const cmd of commands) {
    const keys = canonicalCollisionKeys(cmd.name);
    let collision: CommandSkillCollision | undefined;
    for (const key of keys) {
      const matchingSkills = skillsByKey.get(key);
      if (!matchingSkills?.length) continue;
      const sameHarnessSkill = matchingSkills.find((s) => s.harnesses.some((h) => cmd.harnesses.includes(h)));
      const picked = sameHarnessSkill ?? matchingSkills[0];
      const shared = picked.harnesses.filter((h) => cmd.harnesses.includes(h));
      collision = {
        skillName: picked.name,
        packId: picked.packId,
        harnesses: shared.length ? shared : picked.harnesses,
        detail: shared.length
          ? `Shares name "${picked.name}" with a skill in ${picked.packId} (${shared.join(", ")})`
          : `Shares name "${picked.name}" with skill ${picked.packId}/${picked.name}`,
      };
      break;
    }
    if (collision) cmd.skillCollision = collision;
  }
}

export function scanCommands(homes: Homes, home: string): SlashCommandRecord[] {
  const records: SlashCommandRecord[] = [];
  const quarantined = loadEntityQuarantine(home).filter((item) => item.entityKind === "command");
  const profiles = loadProfiles(home);

  for (const spec of commandRoots(homes)) {
    const rootStat = fs.lstatSync(spec.folder, { throwIfNoEntry: false });
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) continue;

    const found: Array<{ full: string; rel: string; isSymlink: boolean; symlinkTarget?: string }> = [];
    walkCommandFiles(spec.folder, spec.folder, found);
    for (const file of found) {
      const { name, slashName } = commandDisplayName(file.rel);
      const id = `${spec.rootId}:command:${file.rel}`;
      const relFromHome = path.relative(spec.relativeBase, file.full).split(path.sep).join("/");
      let bytes = Buffer.alloc(0);
      let description: string | undefined;
      if (!file.isSymlink) {
        const leaf = routeLeaf(file.full, spec.folder);
        if (leaf && leaf.isFile() && leaf.size <= BigInt(MAX_COMMAND_BYTES)) {
          bytes = fs.readFileSync(file.full);
          description = extractDescription(bytes.toString("utf8"));
        }
      }
      const activeInProfiles = profiles
        .filter((p) => p.on && p.members.some((m) => m.kind === "command" && m.memberId === id))
        .map((p) => p.name);
      const states: HarnessEntityState[] = [
        {
          harness: spec.harness,
          status: "on",
          canToggle: !file.isSymlink,
          mode: file.isSymlink ? "read-only" : "quarantine",
          ...(file.isSymlink
            ? { detail: "Symbolic link metadata only; Packdeck does not read its target" }
            : spec.deprecated
              ? { detail: "Codex deprecated custom prompts; consider using a skill" }
              : {}),
        },
      ];
      records.push({
        id,
        name,
        slashName,
        ...(description ? { description } : {}),
        storage: "standalone-md",
        sourceKind: "installed",
        rootId: spec.rootId,
        packId: spec.packId,
        relativePath: relFromHome,
        sourceFile: file.full,
        ...(file.isSymlink ? { isSymlink: true, symlinkTarget: file.symlinkTarget } : {}),
        ...(spec.deprecated ? { deprecated: true } : {}),
        ...(activeInProfiles.length > 0 ? { activeInProfiles } : {}),
        harnesses: [spec.harness],
        states,
        quarantined: false,
        sha256: file.isSymlink ? "" : sha256Buffer(bytes),
        duplicateStatus: { status: "unique" },
      });
    }
  }

  for (const entry of quarantined) {
    const spec = commandRoots(homes).find((s) => s.rootId === entry.rootId);
    const subRel = entry.relativePath.replace(/^(?:commands|prompts)\//, "");
    const { name, slashName } = commandDisplayName(subRel);
    const harnesses = entry.harnesses?.length ? entry.harnesses : entry.harness ? [entry.harness] : spec ? [spec.harness] : ["claude"];
    const activeInProfiles = profiles
      .filter((p) => p.on && p.members.some((m) => m.kind === "command" && m.memberId === entry.id))
      .map((p) => p.name);
    records.push({
      id: entry.id,
      name,
      slashName,
      ...(entry.metadata?.description ? { description: entry.metadata.description } : {}),
      storage: "standalone-md",
      sourceKind: "installed",
      rootId: entry.rootId,
      packId: entry.packId,
      relativePath: entry.relativePath,
      sourceFile: entry.originalPath,
      ...(entry.isSymlink ? { isSymlink: true, symlinkTarget: entry.symlinkTarget } : {}),
      ...(spec?.deprecated ? { deprecated: true } : {}),
      ...(activeInProfiles.length > 0 ? { activeInProfiles } : {}),
      harnesses,
      states: harnesses.map((harness) => ({
        harness,
        status: "quarantined",
        canToggle: true,
        mode: "quarantine",
        detail: activeInProfiles.length > 0
          ? `Standalone file quarantined; still copied into active profile(s): ${activeInProfiles.join(", ")}`
          : "Moved to Packdeck quarantine; toggle on or run Restore to put back exact bytes",
      })),
      quarantined: true,
      sha256: entry.sha256,
      duplicateStatus: { status: "unique" },
    });
  }

  const packs = loadPacks(home);
  const inventory: Inventory = new Map();
  for (const pack of packs) {
    const filesRoot = packFilesRoot(home, pack.id);
    for (const parts of packParts(filesRoot, pack, inventory)) {
      const root = path.relative(filesRoot, parts.root).split(path.sep).join("/") || ".";
      for (const cmd of parts.commands) {
        const { name, slashName } = commandDisplayName(cmd.name);
        const description = extractDescription(cmd.bytes.toString("utf8"));
        const id = libraryCommandId(pack.id, root, cmd.name);
        const activeInProfiles = profiles
          .filter(
            (p) =>
              p.on &&
              p.members.some(
                (m) =>
                  (isWholePackMember(m) && m.packId === pack.id) ||
                  (m.kind === "command" && m.memberId === id),
              ),
          )
          .map((p) => p.name);
        records.push({
          id,
          name,
          slashName,
          ...(description ? { description } : {}),
          storage: "library-part",
          sourceKind: "library",
          rootId: root,
          packId: pack.id,
          relativePath: cmd.file,
          sourceFile: path.join(parts.root, cmd.file),
          harnesses: ["claude", "codex", "antigravity"],
          states: [
            { harness: "claude", status: "read-only", canToggle: false, mode: "read-only", detail: "Manage through a profile" },
            { harness: "codex", status: "read-only", canToggle: false, mode: "read-only", detail: "Loaded as a skill in Codex profiles" },
          ],
          quarantined: false,
          sha256: sha256Buffer(cmd.bytes),
          duplicateStatus: { status: "unique" },
          loadedBy: PACKDECK_WRITES.command,
          ...(activeInProfiles.length > 0 ? { activeInProfiles } : {}),
          ...(cmd.written === null ? { notWritten: "its front matter is in a form Packdeck does not read" } : {}),
          ...(cmd.unreadable.length > 0 ? { leftOut: cmd.unreadable } : {}),
        });
      }
    }
  }

  records.sort((a, b) => a.name.localeCompare(b.name) || a.sourceKind.localeCompare(b.sourceKind) || a.id.localeCompare(b.id));
  assignDuplicateAndCollisionStatuses(records, homes, home);
  return records;
}

export interface CommandToggleResult {
  command: SlashCommandRecord;
  changed: boolean;
  effects: string[];
}

export interface CommandSourceRead {
  command: SlashCommandRecord;
  content: string;
}

export function toggleCommand(
  home: string,
  options: ApplyOptions,
  id: string,
  enabled: boolean,
): CommandToggleResult {
  const target = scanCommands(options.homes, home).find((item) => item.id === id);
  if (!target) throw new PackdeckError(`no slash command found: ${id}`);
  if (target.sourceKind !== "installed") {
    throw new PackdeckError(`library command ${target.slashName} is managed through profiles, not direct toggling`);
  }
  if (target.isSymlink && !target.quarantined) {
    throw new PackdeckError(`cannot toggle linked command ${target.slashName}: Packdeck leaves symbolic links untouched`);
  }

  const allowRoots = [...new Set([...options.allowRoots, ...entityAllowRoots(options.homes)])];
  if (!enabled) {
    if (target.quarantined) return { command: target, changed: false, effects: [] };
    quarantineEntity(
      home,
      {
        entityKind: "command",
        harness: target.harnesses[0],
        harnesses: target.harnesses,
        id: target.id,
        rootId: target.rootId,
        packId: target.packId,
        relativePath: target.relativePath,
        name: target.name,
        targetPath: target.sourceFile,
        metadata: {
          ...(target.description ? { description: target.description } : {}),
        },
      },
      allowRoots,
    );
  } else {
    if (!target.quarantined) return { command: target, changed: false, effects: [] };
    const entry = loadEntityQuarantine(home).find((item) => item.entityKind === "command" && item.id === target.id);
    if (!entry) throw new PackdeckError(`no quarantined command record found for ${target.id}`);
    restoreQuarantinedEntity(home, entry, allowRoots);
  }

  const updated = scanCommands(options.homes, home).find((item) => item.id === id) ?? target;
  const reload = target.harnesses.map(harnessReloadLine).filter((line): line is string => Boolean(line));
  const profileNote =
    !enabled && target.activeInProfiles?.length
      ? [`Standalone file quarantined; generated copy remains active in profile(s): ${target.activeInProfiles.join(", ")}`]
      : [];
  return { command: updated, changed: true, effects: [...new Set([...reload, ...profileNote])] };
}

export function toggleCommandsMany(
  home: string,
  options: ApplyOptions,
  items: Array<{ id: string; enabled: boolean }>,
): { results: CommandToggleResult[]; effects: string[]; errors: Array<{ id: string; error: string }> } {
  const results: CommandToggleResult[] = [];
  const effects: string[] = [];
  const errors: Array<{ id: string; error: string }> = [];
  for (const item of items) {
    try {
      const res = toggleCommand(home, options, item.id, item.enabled);
      results.push(res);
      effects.push(...res.effects);
    } catch (error) {
      errors.push({ id: item.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, effects: [...new Set(effects)], errors };
}

export function readCommandSource(homes: Homes, home: string, id: string): CommandSourceRead {
  const cmd = scanCommands(homes, home).find((item) => item.id === id);
  if (!cmd) throw new PackdeckError(`no slash command found: ${id}`);
  if (cmd.quarantined) {
    const entry = loadEntityQuarantine(home).find((item) => item.entityKind === "command" && item.id === cmd.id);
    if (!entry) throw new PackdeckError(`quarantined copy missing for ${cmd.slashName}`);
    const leaf = routeLeaf(entry.quarantinePath, path.join(home, "disabled"));
    if (!leaf || !leaf.isFile() || leaf.size > BigInt(MAX_COMMAND_BYTES)) {
      throw new PackdeckError(`quarantined command ${cmd.slashName} is missing, linked, or too large to read`);
    }
    return { command: cmd, content: fs.readFileSync(entry.quarantinePath, "utf8") };
  }
  if (cmd.isSymlink) {
    throw new PackdeckError(`command ${cmd.slashName} is a symbolic link; Packdeck does not read its target`);
  }
  if (cmd.sourceKind === "installed") {
    const resolved = resolveInstalledCommandFile(homes, cmd.packId, cmd.relativePath, entityAllowRoots(homes));
    if (!resolved) {
      throw new PackdeckError(`command ${cmd.slashName} is outside allowed command folders, linked, or not a plain markdown file`);
    }
    const leaf = routeLeaf(resolved.file, resolved.root);
    if (!leaf || !leaf.isFile() || leaf.size > BigInt(MAX_COMMAND_BYTES)) {
      throw new PackdeckError(`${cmd.slashName} is missing, linked, or too large to preview`);
    }
    return { command: cmd, content: fs.readFileSync(resolved.file, "utf8") };
  }
  // Library command: verify plain file strictly inside its pack's files root.
  const filesRoot = packFilesRoot(home, cmd.packId);
  const leaf = routeLeaf(cmd.sourceFile, filesRoot);
  if (!leaf || !leaf.isFile() || leaf.size > BigInt(MAX_COMMAND_BYTES)) {
    throw new PackdeckError(`library command ${cmd.slashName} is missing, linked, or too large to preview`);
  }
  return { command: cmd, content: fs.readFileSync(cmd.sourceFile, "utf8") };
}
