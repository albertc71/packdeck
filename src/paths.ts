import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HARNESSES, configReadersOfRoot, loadsSkillAt, readersOfRoot } from "./harness-registry.ts";
import { shellVariables } from "./hook-home.ts";
import { resolveLinks } from "./resolve-links.ts";
import type { HarnessId, Homes, SkillRoot } from "./types.ts";
import { skillLinkName, skillNameKey } from "./skill-folder.ts";

interface SkillRootSpec {
  id: string;
  relPath: string[];
  envVar: string;
  system?: boolean;
}

// Which harnesses read each root, and which of them switch its skills through their own settings, comes from the
// harness registry, so a root is described once.
const SKILL_ROOT_SPECS: SkillRootSpec[] = [
  { id: "claude", relPath: [".claude", "skills"], envVar: "PACKDECK_CLAUDE_SKILLS" },
  { id: "agents", relPath: [".agents", "skills"], envVar: "PACKDECK_AGENTS_SKILLS" },
  { id: "grok", relPath: [".grok", "skills"], envVar: "PACKDECK_GROK_SKILLS" },
  { id: "codex", relPath: [".codex", "skills"], envVar: "PACKDECK_CODEX_SKILLS" },
  { id: "gemini", relPath: [".gemini", "config", "skills"], envVar: "PACKDECK_GEMINI_SKILLS" },
  { id: "cursor", relPath: [".cursor", "skills"], envVar: "PACKDECK_CURSOR_SKILLS" },
  { id: "cursor-system", relPath: [".cursor", "skills-cursor"], envVar: "PACKDECK_CURSOR_SYSTEM_SKILLS", system: true },
  { id: "pi", relPath: [".pi", "agent", "skills"], envVar: "PACKDECK_PI_SKILLS" },
  { id: "copilot", relPath: [".copilot", "skills"], envVar: "PACKDECK_COPILOT_SKILLS" },
  { id: "kimi", relPath: [".kimi", "skills"], envVar: "PACKDECK_KIMI_SKILLS" },
  { id: "kimi-code", relPath: [".kimi-code", "skills"], envVar: "PACKDECK_KIMI_CODE_SKILLS" },
  { id: "config-agents", relPath: [".config", "agents", "skills"], envVar: "PACKDECK_CONFIG_AGENTS_SKILLS" },
  { id: "opencode", relPath: [".config", "opencode", "skills"], envVar: "PACKDECK_OPENCODE_SKILLS" },
];

const rootHarnesses = (id: string): HarnessId[] => readersOfRoot(id);
const rootConfigHarnesses = (id: string): HarnessId[] => configReadersOfRoot(id);

const SPEC_BY_ID = new Map(SKILL_ROOT_SPECS.map((spec) => [spec.id, spec]));

export function harnessesForRoot(rootId: string): HarnessId[] {
  return SPEC_BY_ID.has(rootId) ? rootHarnesses(rootId) : ["custom"];
}

export function configHarnessesForRoot(packId: string): HarnessId[] {
  if (!packId.startsWith("installed:")) return HARNESSES.filter((spec) => spec.profile !== "none").map((spec) => spec.id);
  const rootId = packId.slice("installed:".length);
  return rootConfigHarnesses(rootId);
}

export function skillRootMeta(skill: { packId: string; rootId?: string; relativePath?: string; harnesses?: HarnessId[] }): {
  rootId: string;
  harnesses: HarnessId[];
  configHarnesses: HarnessId[];
} {
  const rootId = skill.rootId ?? (skill.packId.startsWith("installed:") ? skill.packId.slice("installed:".length) : "library");
  const readers = skill.harnesses ?? (skill.packId.startsWith("installed:") ? harnessesForRoot(rootId) : configHarnessesForRoot(skill.packId));
  const { relativePath } = skill;
  const harnesses = relativePath === undefined ? readers : readers.filter((id) => loadsSkillAt(id, rootId, relativePath));
  const configHarnesses = configHarnessesForRoot(skill.packId);
  return { rootId, harnesses, configHarnesses };
}

// Where a path really leads: its deepest existing folder with every link and junction followed, then the
// part not made yet. Two spellings of one folder, or a link into the library, compare as the same place.
export function realPath(value: string): string {
  const resolved = path.resolve(value);
  let existing = resolved;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(existing), ...rest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

export function pathsOverlap(a: string, b: string): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (value: string) => {
    const resolved = path.resolve(value);
    return fold ? resolved.toLowerCase() : resolved;
  };
  const left = norm(a);
  const right = norm(b);
  if (insideSource(left, right) || insideSource(right, left)) return true;
  try {
    const realLeft = norm(resolveLinks(a));
    const realRight = norm(resolveLinks(b));
    return insideSource(realLeft, realRight) || insideSource(realRight, realLeft);
  } catch {
    return false;
  }
}

export function defaultHomes(home = os.homedir(), platform: NodeJS.Platform = process.platform): Homes {
  const isRealHome = path.resolve(home) === path.resolve(os.homedir());
  return {
    userHome: home,
    packdeck: path.join(home, ".packdeck"),
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    gemini: path.join(home, ".gemini", "config"),
    geminiCli: path.join(home, ".gemini"),
    grok: path.join(home, ".grok"),
    ...(platform !== "win32" && isRealHome ? { grokSystem: "/etc/grok" } : {}),
    pi: path.join(home, ".pi", "agent"),
    copilot: path.join(home, ".copilot"),
    kimi: path.join(home, ".kimi"),
    kimiCode: path.join(home, ".kimi-code"),
    opencode: path.join(home, ".config", "opencode"),
    cursor: path.join(home, ".cursor"),
    agents: path.join(home, ".agents"),
    skillRoots: SKILL_ROOT_SPECS.map((spec) => ({
      id: spec.id,
      path: path.join(home, ...spec.relPath),
      harnesses: rootHarnesses(spec.id),
      configHarnesses: rootConfigHarnesses(spec.id),
      ...(spec.system ? { system: true } : {}),
    })),
  };
}

// On Windows, a copied environment keeps each variable's original spelling, while Windows treats names without
// case and passes a child the first spelling in sorted order when two differ only in case.
export function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "win32") return Object.hasOwn(env, name) ? env[name] : undefined;
  const target = name.toUpperCase();
  for (const key of Object.keys(env).sort()) {
    if (key.toUpperCase() === target && env[key] !== undefined) return env[key];
  }
  return undefined;
}

export function homesFromEnv(env: NodeJS.ProcessEnv, fallback = os.homedir(), platform: NodeJS.Platform = process.platform): Homes {
  const base = defaultHomes(fallback, platform);
  const read = (name: string) => envValue(env, name, platform);
  const claude = read("PACKDECK_CLAUDE_HOME") || read("CLAUDE_CONFIG_DIR") || base.claude;
  const codex = read("PACKDECK_CODEX_HOME") || read("CODEX_HOME") || base.codex;
  const grok = read("PACKDECK_GROK_HOME") || read("GROK_HOME") || base.grok;
  const pi = read("PACKDECK_PI_HOME") || read("PI_CODING_AGENT_DIR") || base.pi!;
  const copilot = read("PACKDECK_COPILOT_HOME") || base.copilot!;
  const kimi = read("PACKDECK_KIMI_HOME") || base.kimi!;
  const kimiCode = read("PACKDECK_KIMI_CODE_HOME") || base.kimiCode!;
  const opencode = read("PACKDECK_OPENCODE_HOME") || base.opencode!;
  const cursor = read("PACKDECK_CURSOR_HOME") || base.cursor!;
  const agents = read("PACKDECK_AGENTS_HOME") || base.agents!;
  const grokSystem = read("PACKDECK_GROK_SYSTEM_DIR") ?? base.grokSystem;
  const derivedPath = (id: string, fallbackPath: string): string => {
    if (id === "claude") return path.join(claude, "skills");
    if (id === "codex") return path.join(codex, "skills");
    if (id === "grok") return path.join(grok, "skills");
    if (id === "pi") return path.join(pi, "skills");
    if (id === "copilot") return path.join(copilot, "skills");
    if (id === "kimi") return path.join(kimi, "skills");
    if (id === "kimi-code") return path.join(kimiCode, "skills");
    if (id === "opencode") return path.join(opencode, "skills");
    if (id === "cursor") return path.join(cursor, "skills");
    if (id === "agents") return path.join(agents, "skills");
    return fallbackPath;
  };
  return {
    userHome: fallback,
    ...(process.platform === "win32" ? { windowsEnv: shellVariables(env) } : {}),
    packdeck: read("PACKDECK_HOME") ?? base.packdeck,
    claude,
    codex,
    gemini: read("PACKDECK_GEMINI_HOME") ?? base.gemini,
    geminiCli: read("PACKDECK_GEMINI_CLI_HOME") ?? path.join(read("GEMINI_CLI_HOME") || fallback, ".gemini"),
    grok,
    ...(grokSystem ? { grokSystem } : {}),
    pi,
    copilot,
    kimi,
    kimiCode,
    opencode,
    cursor,
    agents,
    skillRoots: SKILL_ROOT_SPECS.map((spec, index) => ({
      id: spec.id,
      path: read(spec.envVar) ?? derivedPath(spec.id, base.skillRoots[index].path),
      harnesses: rootHarnesses(spec.id),
      configHarnesses: rootConfigHarnesses(spec.id),
      ...(spec.system ? { system: true } : {}),
    })),
  };
}

export function resolveHarnessHomes(homes: Homes): {
  userHome: string;
  claude: string;
  codex: string;
  gemini: string;
  geminiCli: string;
  grok: string;
  grokSystem: string | null;
  pi: string;
  copilot: string;
  kimi: string;
  kimiCode: string;
  opencode: string;
  cursor: string;
  agents: string;
} {
  const userHome = homes.userHome ?? path.dirname(homes.claude);
  const rootParent = (id: string, fallback: string): string => {
    const found = homes.skillRoots.find((root) => root.id === id);
    if (!found) return fallback;
    // Derive the harness home only when the root keeps the conventional <home>/skills layout.
    return path.basename(found.path) === "skills" ? path.dirname(found.path) : fallback;
  };
  return {
    userHome,
    claude: homes.claude,
    codex: homes.codex,
    gemini: homes.gemini,
    geminiCli: homes.geminiCli ?? path.join(userHome, ".gemini"),
    grok: homes.grok,
    grokSystem: homes.grokSystem !== undefined ? (homes.grokSystem || null) : null,
    pi: homes.pi ?? rootParent("pi", path.join(userHome, ".pi", "agent")),
    copilot: homes.copilot ?? rootParent("copilot", path.join(userHome, ".copilot")),
    kimi: homes.kimi ?? rootParent("kimi", path.join(userHome, ".kimi")),
    kimiCode: homes.kimiCode ?? rootParent("kimi-code", path.join(userHome, ".kimi-code")),
    opencode: homes.opencode ?? rootParent("opencode", path.join(userHome, ".config", "opencode")),
    cursor: homes.cursor ?? rootParent("cursor", path.join(userHome, ".cursor")),
    agents: homes.agents ?? rootParent("agents", path.join(userHome, ".agents")),
  };
}

// Allowed roots for safe hook and agent quarantine, stash, and settings writes.
export function entityAllowRoots(homes: Homes): string[] {
  const resolved = resolveHarnessHomes(homes);
  return [
    homes.packdeck,
    resolved.claude,
    resolved.codex,
    resolved.gemini,
    resolved.grok,
    resolved.pi,
    resolved.copilot,
    resolved.kimi,
    resolved.kimiCode,
    resolved.opencode,
    resolved.cursor,
    resolved.agents,
    ...homes.skillRoots.map((root) => root.path),
  ];
}

export function harnessRootForInstalledPack(homes: Homes, packId: string): string | null {
  if (!packId.startsWith("installed:")) return null;
  const rootId = packId.slice("installed:".length);
  const resolved = resolveHarnessHomes(homes);
  const map: Record<string, string> = {
    claude: resolved.claude,
    grok: resolved.grok,
    codex: resolved.codex,
    gemini: resolved.gemini,
    pi: resolved.pi,
    copilot: resolved.copilot,
    kimi: resolved.kimi,
    "kimi-code": resolved.kimiCode,
    opencode: resolved.opencode,
    cursor: resolved.cursor,
    agents: resolved.agents,
  };
  return map[rootId] ?? null;
}

// The place a root-relative installed markdown subagent path names strictly inside its harness's agents folder, whether
// or not a file is there, refusing absolute paths, traversal, non-markdown files and paths outside allowRoots.
export function installedAgentPlace(
  homes: Homes,
  packId: string,
  relativePath: string,
  allowRoots?: string[],
): { file: string; root: string } | null {
  const root = harnessRootForInstalledPack(homes, packId);
  if (!root || !relativePath) return null;
  if (path.isAbsolute(relativePath)) return null;
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  const first = segments[0];
  const validFolder = first === "agents" || (packId === "installed:opencode" && first === "agent");
  if (!validFolder) return null;
  if (!normalized.toLowerCase().endsWith(".md")) return null;
  const candidate = path.resolve(root, ...segments);
  if (!insideRoot(candidate, [root])) return null;
  if (allowRoots && !insideRoot(candidate, allowRoots)) return null;
  return { file: candidate, root };
}

// The same place, only while a plain file is there and nothing on the way to it is a link.
export function resolveInstalledAgentFile(
  homes: Homes,
  packId: string,
  relativePath: string,
  allowRoots?: string[],
): { file: string; root: string } | null {
  const place = installedAgentPlace(homes, packId, relativePath, allowRoots);
  return place && routeLeaf(place.file, place.root)?.isFile() ? place : null;
}

// Only folders the harness still loads as custom commands belong here. Restore uses the
// quarantine record and the original path, including for formats that are no longer managed.
export function installedCommandRoots(homes: Homes) {
  const resolved = resolveHarnessHomes(homes);
  return ([
    ["claude", "commands"], ["grok", "commands"], ["cursor", "commands"],
    ["pi", "prompts"], ["opencode", "commands"],
  ] as const).map(([rootId, folderName]) => ({
    rootId,
    packId: `installed:${rootId}`,
    harness: rootId,
    folderName,
    folder: path.join(resolved[rootId], folderName),
    relativeBase: resolved[rootId],
  }));
}

// The place a home-relative installed command path names inside its agent's commands folder, whether or not a file is
// there, refusing absolute paths, traversal, non-markdown files and paths outside allowRoots.
export function installedCommandPlace(
  homes: Homes,
  packId: string,
  relativePath: string,
  allowRoots?: string[],
): { file: string; root: string } | null {
  const spec = installedCommandRoots(homes).find((item) => item.packId === packId);
  if (!spec || !relativePath || path.isAbsolute(relativePath)) return null;
  const root = spec.relativeBase;
  const normalized = relativePath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null;
  if (segments[0] !== spec.folderName || !normalized.toLowerCase().endsWith(".md")) return null;
  const candidate = path.resolve(root, ...segments);
  if (!insideRoot(candidate, [root])) return null;
  if (allowRoots && !insideRoot(candidate, allowRoots)) return null;
  return { file: candidate, root };
}

// The same place, only while a plain file is there and nothing on the way to it is a link.
export function resolveInstalledCommandFile(
  homes: Homes,
  packId: string,
  relativePath: string,
  allowRoots?: string[],
): { file: string; root: string } | null {
  const place = installedCommandPlace(homes, packId, relativePath, allowRoots);
  return place && routeLeaf(place.file, place.root)?.isFile() ? place : null;
}

export function withCustomSkillRoots(homes: Homes, customRoots: Array<{ id: string; path: string }>): Homes {
  if (!customRoots.length) return homes;
  const existing = new Set(homes.skillRoots.map((root) => root.id));
  const extra: SkillRoot[] = customRoots
    .filter((root) => root.id && root.path && !existing.has(root.id))
    .map((root) => ({ id: root.id, path: path.resolve(root.path), harnesses: ["custom"], configHarnesses: [], custom: true }));
  if (!extra.length) return homes;
  return { ...homes, skillRoots: [...homes.skillRoots, ...extra] };
}

export const NESTED_QUARANTINE_DIR = ".nested";

export function skillQuarantineRoots(home: string, rootId: string): [string, string] {
  return [path.join(home, "disabled", rootId), path.join(home, "disabled", NESTED_QUARANTINE_DIR, rootId)];
}

export function packDir(home: string, packId: string): string {
  return path.join(home, "library", encodePackId(packId));
}

// The folder every saved pack lives in. Reads for a mix of library packs stay inside it and never pass through a
// link; skills already on this computer are held to their configured skill root instead.
export function libraryRoot(home: string): string {
  return path.join(home, "library");
}

export function packFilesRoot(home: string, packId: string): string {
  return path.join(packDir(home, packId), "files");
}

// True when target is a link, sits outside within, or is reached from within (itself included) through a link.
// It uses lstat only, so it never reads what a link points to.
export function reachedThroughLink(target: string, within: string): boolean {
  return routeLeaf(target, within) === null;
}

// The lstat of target's own leaf, taken by the same walk that finds no link on the way to it and in it: null when the
// route holds a link or could not be checked. What is returned is the very observation that accepted the route.
// watch, when given, is shown each folder or file the walk looks at, as it saw it, and failed the error that stopped it.
export type RouteWatch = (place: string, stat: fs.BigIntStats | null) => void;

export function routeLeaf(target: string, within: string, watch?: RouteWatch, failed?: (error: unknown) => void): fs.BigIntStats | null {
  const base = path.resolve(within);
  const full = path.resolve(target);
  // path.relative folds case on Windows even in a folder that tells case apart, and keeps it on a macOS volume
  // that does not, so neither its answer nor a string comparison says which folder target names. The chain is
  // walked as target spells it: its leading part must be within itself or, spelled another way, the same plain
  // folder on disk, never one beside it.
  const start = full.slice(0, base.length);
  const rest = full.slice(base.length);
  if (rest && !rest.startsWith(path.sep) && !base.endsWith(path.sep)) return null;
  if (start !== base && !sameFolderSpelledPlainly(start, base)) return null;
  const steps = rest.split(path.sep).filter(Boolean);
  let current = start;
  let leaf: fs.BigIntStats | null = null;
  for (const step of ["", ...steps]) {
    current = step ? path.join(current, step) : current;
    try {
      leaf = fs.lstatSync(current, { bigint: true });
      watch?.(current, leaf);
      if (leaf.isSymbolicLink()) return null;
    } catch (error) {
      failed?.(error);
      return null;
    }
  }
  return leaf;
}

export function sameEntry(before: fs.BigIntStats, after: fs.BigIntStats | null): boolean {
  return !!after && before.ino !== 0n && before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.nlink === after.nlink && before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs && before.size === after.size;
}

// Whether the file now at a name is the one saved earlier, each given as a string that ends in its creation time. Windows gives a
// file that takes a name the creation time of the file that left it moments before, so a rename can change it there, but its file
// number carries a reuse count. Elsewhere a number can be used again at once, and only the time tells two files apart.
export function sameSavedFile(saved: string | null | undefined, now: string | null): boolean {
  if (!saved || !now) return false;
  const number = (id: string) => id.slice(0, id.lastIndexOf(":"));
  return saved === now || (process.platform === "win32" && number(saved) === number(now));
}

// A settings file or install record can be replaced with a pipe between the scan and the write.
export function readRegularBytes(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`);
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function readRegularText(file: string): string {
  return readRegularBytes(file).toString("utf8");
}

// Check the opened file, not the pathname, so replacing it with a pipe cannot block the read.
export function readBoundedFile(file: string, maxBytes: number): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    const tooLarge = () => new Error(`larger than ${maxBytes / (1024 * 1024)} MiB`);
    if (stat.size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    const chunk = Buffer.allocUnsafe(Math.min(Math.max(stat.size, 4096), 65536));
    let total = 0;
    for (;;) {
      const count = fs.readSync(fd, chunk, 0, chunk.length, total);
      if (count === 0) return Buffer.concat(chunks, total);
      total += count;
      if (total > maxBytes) throw tooLarge();
      chunks.push(Buffer.from(chunk.subarray(0, count)));
    }
  } finally {
    fs.closeSync(fd);
  }
}

const OPEN_PLAIN = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

function plainReader(file: string, boundary: string, seen: fs.BigIntStats) {
  if (!seen.isFile()) throw new Error("the skill file is not a plain file");
  const fd = fs.openSync(file, OPEN_PLAIN);
  const check = () => {
    if (!sameEntry(seen, fs.fstatSync(fd, { bigint: true })) || !sameEntry(seen, routeLeaf(file, boundary))) {
      throw new Error("the skill file changed while being read");
    }
  };
  return { fd, check };
}

export function readPlain<T>(file: string, boundary: string, seen: fs.BigIntStats, read: (fd: number) => T): T {
  const { fd, check } = plainReader(file, boundary, seen);
  try {
    check();
    const value = read(fd);
    check();
    return value;
  } finally { fs.closeSync(fd); }
}

export function safeReadPlainBytes(file: string, boundary: string, maxBytes: number): Buffer | null {
  try {
    const leaf = routeLeaf(file, boundary);
    if (!leaf || !leaf.isFile() || leaf.size > BigInt(maxBytes)) return null;
    return readPlain(file, boundary, leaf, (fd) => fs.readFileSync(fd));
  } catch {
    return null;
  }
}

export async function readPlainYielding<T>(file: string, boundary: string, seen: fs.BigIntStats, read: (fd: number) => Promise<T>): Promise<T> {
  const { fd, check } = plainReader(file, boundary, seen);
  try {
    check();
    const value = await read(fd);
    check();
    return value;
  } finally { fs.closeSync(fd); }
}

// True only when nothing is at target as seen from within: lstat finds no entry there, and the nearest folder on the
// way that is there is reached from within without a link, or, when within is missing too, is a plain folder above it.
// A link or any other error on the way leaves it unknown, since what is missing at the end of a link says nothing about
// the place target names. lstat only, as above.
// watch is shown each place found missing on the way up (stat null) and each step of the walk to the nearest one there.
export function missingPlainly(target: string, within: string, watch?: RouteWatch): boolean {
  const base = path.resolve(within);
  const full = path.resolve(target);
  if (full !== base && !full.startsWith(base.endsWith(path.sep) ? base : base + path.sep)) return false;
  for (let current = full; ; current = path.dirname(current)) {
    try {
      fs.lstatSync(current);
      return current !== full && routeLeaf(current, base, watch) !== null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
      watch?.(current, null);
    }
    if (current === base) break;
  }
  // within itself missing: nothing below it is there either, if the folder that holds it is plainly a folder.
  for (let current = path.dirname(base); ; current = path.dirname(current)) {
    try {
      const stats = fs.lstatSync(current);
      return stats.isDirectory() && !stats.isSymbolicLink();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current) return false;
    }
  }
}

// Two spellings of one plain folder: the file system gives both the same identity, and every folder the other
// spelling names from where it first differs is a plain folder, not a link, since lstat on the last folder alone
// would not see a link earlier on the way. lstat only, as above.
export function sameFolderSpelledPlainly(alias: string, folder: string): boolean {
  return folderSpelling(alias, folder) === "same";
}

function folderLook(place: string): fs.BigIntStats | "absent" | null {
  try {
    return fs.lstatSync(place, { bigint: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR" ? "absent" : null;
  }
}

// Whether two spellings name one plain folder: same as above; different when one names nothing or something that is no
// folder, or both name folders the volume tells apart; unchecked when that cannot be told: a look fails, a look gives
// no file identity (an inode of 0, which every folder on such a volume shares), or the spellings agree on the folder but
// the alias reaches it through a link or something that cannot be read on the way.
export function folderSpelling(alias: string, folder: string): "same" | "different" | "unchecked" {
  const [a, b] = [folderLook(alias), folderLook(folder)];
  if (a === "absent" || b === "absent") return "different";
  if (a === null || b === null) return "unchecked";
  if (!a.isDirectory() || !b.isDirectory()) return "different";
  if (a.ino === 0n || b.ino === 0n) return "unchecked";
  if (a.dev !== b.dev || a.ino !== b.ino) return "different";
  return plainAlias(alias, folder);
}

function plainAlias(alias: string, folder: string): "same" | "unchecked" {
  try {
    const parts = alias.split(path.sep);
    const known = folder.split(path.sep);
    let at = 0;
    while (at < parts.length && parts[at] === known[at]) at++;
    for (let end = Math.max(at, 1); end <= parts.length; end++) {
      // A drive or root alone ("C:" or "") names the current folder there, so it is read with its separator.
      const prefix = parts.slice(0, end).join(path.sep);
      const step = fs.lstatSync(end === 1 ? prefix + path.sep : prefix);
      if (step.isSymbolicLink() || !step.isDirectory()) return "unchecked";
    }
    return "same";
  } catch {
    return "unchecked";
  }
}

// For one read-only audit, an exact path counts as contained even if absent, unreadable or not a
// directory. That lexical match does not verify a plain folder. Only other spellings need the identity
// and link checks of folderSpelling; a failed look stays uncertain for every part in this audit.
export function indexFolderSpellings(folders: readonly string[]) {
  const exact = new Set(folders.map((folder) => path.resolve(folder)));
  const byId = new Map<string, string[]>();
  const id = (stat: fs.BigIntStats) => `${stat.dev}:${stat.ino}`;
  let present = false, unreadable = false, unidentified = false;
  for (const folder of exact) {
    const stat = folderLook(folder);
    if (stat === "absent") continue;
    present = true;
    if (stat === null) unreadable = true;
    else if (stat.isDirectory()) {
      if (stat.ino === 0n) unidentified = true;
      else {
        const key = id(stat);
        const bucket = byId.get(key);
        if (bucket) bucket.push(folder);
        else byId.set(key, [folder]);
      }
    }
  }
  const compare = (alias: string): "same" | "different" | "unchecked" => {
    if (exact.has(alias)) return "same";
    if (!present) return "different";
    const stat = folderLook(alias);
    if (stat === "absent") return "different";
    if (stat === null) return "unchecked";
    if (stat.isDirectory()) {
      const matches = byId.get(id(stat));
      if (matches) return matches.some((folder) => plainAlias(alias, folder) === "same") ? "same" : "unchecked";
      if (unidentified || (stat.ino === 0n && byId.size > 0)) return "unchecked";
    }
    return unreadable ? "unchecked" : "different";
  };
  const seen = new Map<string, ReturnType<typeof compare>>();
  return (alias: string) => {
    const result = seen.get(alias) ?? compare(alias);
    seen.set(alias, result);
    return result;
  };
}

export { skillLinkName, skillNameKey };

export function encodePackId(packId: string): string {
  return packId.replaceAll(":", "--").replaceAll("/", "__");
}

export function pluginSlug(profileName: string): string {
  const slug = profileName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `pd-${slug || "profile"}`;
}

// Whether a plugin name is one pluginSlug gives a profile's generated plugin.
export const isPluginSlug = (name: string): boolean => /^pd-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);

// Node's lstatSync(..., { throwIfNoEntry: false }) only suppresses ENOENT; when a confirmed plain file sits where
// an ancestor folder belongs, POSIX lstat throws ENOTDIR. Treat only that plain-file blocker as no entry so
// ENOTDIR reached through a symbolic link still surfaces.
export function lstatOrAbsent(target: string, within?: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || (code === "ENOTDIR" && blockedByPlainFile(path.dirname(target), within))) return undefined;
    throw error;
  }
}

export function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

// Stable macOS root aliases (/var -> /private/var, /tmp -> /private/tmp, /etc -> /private/etc) that an explicitly
// configured home outside the login home may sit below, without relaxing checks on redirected agent paths.
function systemAliasPrefix(full: string): string | null {
  if (process.platform !== "darwin") return null;
  for (const name of ["var", "tmp", "etc"]) {
    const alias = `/${name}`;
    if (full === alias || !insideSource(full, alias)) continue;
    try {
      if (fs.lstatSync(alias).isSymbolicLink() && fs.realpathSync.native(alias) === `/private${alias}` && isDirectory(alias)) {
        return alias;
      }
    } catch {
      // Unreadable root entry is not a confirmed system alias.
    }
  }
  return null;
}

// True only when dir itself, or an ancestor down to it, is a plain regular file with no symbolic link on or above it.
// Pass within (such as homes.userHome, or "" when no login home is set) for configured homes so an accepted home
// directory alias or a stable macOS /var, /tmp, or /etc alias does not hide a plain blocker while links along the
// agent route still return false. Omit within for saved canonical homes so any link from the root down returns false.
export function blockedByPlainFile(dir: string, within?: string): boolean {
  if (!dir) return false;
  const full = path.resolve(dir);
  let current = path.parse(full).root;
  if (within !== undefined) {
    const base = within ? path.resolve(within) : "";
    if (base && full !== base && insideSource(full, base) && isDirectory(base)) {
      current = base;
    } else {
      current = systemAliasPrefix(full) ?? current;
    }
  }
  const rest = full.slice(current.length).split(path.sep).filter(Boolean);
  for (const step of rest) {
    current = path.join(current, step);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) return false;
    if (stat.isFile()) return true;
    if (!stat.isDirectory()) return false;
  }
  return false;
}

export function insideRoot(target: string, roots: string[]): boolean {
  const resolved = path.resolve(target);
  return roots.some((root) => {
    const allowed = path.resolve(root);
    return resolved === allowed || resolved.startsWith(allowed + path.sep);
  });
}

// For a source folder only, never a settings boundary: the source may be a file system root, which already ends in
// its separator, and Windows names one drive or share in either case while Node's realpathSync keeps the spelling
// it was given ("c:\" beside "C:\Users"). Only the root is compared without case; folders under it keep their
// exact spelling.
export function insideSource(target: string, source: string): boolean {
  const full = path.resolve(target);
  const base = path.resolve(source);
  const fullRoot = path.parse(full).root;
  const baseRoot = path.parse(base).root;
  if (process.platform === "win32" ? fullRoot.toLowerCase() !== baseRoot.toLowerCase() : fullRoot !== baseRoot) return false;
  const rest = full.slice(fullRoot.length);
  const within = base.slice(baseRoot.length);
  return within === "" || rest === within || rest.startsWith(within + path.sep);
}

// The places opening a file or folder goes through: every folder on the way and the target itself, and the same for
// where each link leads. A link that leads nowhere is followed too, since switching an item on can put back what it
// leads to. asFolder is true when more path segments remain after that place, so opening it enters it as a folder.
export function linkSteps(file: string): Array<{ place: string; asFolder: boolean }> {
  const steps: Array<{ place: string; asFolder: boolean }> = [];
  let folder = "";
  let rest: string[] = [];
  const goTo = (target: string) => {
    folder = path.parse(target).root;
    rest = [...target.slice(folder.length).split(path.sep), ...rest];
  };
  goTo(path.resolve(file));
  for (let links = 0; rest.length > 0;) {
    const place = path.join(folder, rest.shift()!);
    const asFolder = rest.length > 0;
    let link: string | null = null;
    try {
      link = fs.readlinkSync(place);
    } catch {
      // Not a link, or not there.
    }
    if (link !== null && links++ < 40) {
      steps.push({ place, asFolder });
      // Folder is a real place, so each .. in the link's text steps back from where the names before it led, as the system
      // does. path.resolve drops a name and the .. after it unread, as Windows itself does before it opens a path.
      if (process.platform === "win32") goTo(path.resolve(folder, link));
      else goTo(path.isAbsolute(link) ? link : `${folder}/${link}`);
    } else {
      try {
        folder = fs.realpathSync.native(place);
      } catch {
        folder = place;
      }
      steps.push({ place: folder, asFolder });
    }
  }
  return steps;
}

// The place target names, as the file system spells it, so two spellings of one folder, such as another letter case on
// a volume that ignores it or a path through a link, are one key. A place not made yet is named under the nearest
// folder that is there, resolved, so a link on the way to it is followed now rather than recorded and followed again
// later. null when something on the way is there but cannot be resolved, such as a link that leads nowhere.
export function resolvedPlace(target: string): string | null {
  const rest: string[] = [];
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch (error) {
      if (!missing(error) || path.dirname(current) === current) return null;
      try {
        fs.lstatSync(current);
        return null;
      } catch (entryError) {
        if (!missing(entryError)) return null;
      }
      rest.unshift(path.basename(current));
    }
  }
}

export function linkPlaces(file: string): string[] {
  return linkSteps(file).map(({ place }) => place);
}

// Places outside base that opening any of files passes through or reaches via links, for naming a closed target folder.
export function linkedTargets(base: string, ...files: (string | undefined)[]): string[] {
  const found: string[] = [];
  for (const file of files) {
    if (!file) continue;
    const steps = linkPlaces(file);
    for (let i = 0; i < steps.length; i++) {
      const place = steps[i];
      if (i < steps.length - 1 && insideSource(steps[i + 1], place)) continue;
      if (insideSource(base, place) || insideSource(place, base)) continue;
      if (!found.includes(place)) found.push(place);
    }
  }
  return found;
}

// Windows and macOS open one file under any letter case, and the file system cannot give the real name of an item that
// is switched off. On a volume there that does tell cases apart, the worst this does is refuse a switch.
export function sameSpelling(place: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? place.normalize("NFC").toLowerCase() : place;
}

// The place target names, as the file system spells it, so two spellings of one folder, such as another letter case on
// a volume that ignores it or a path through a link, are one key. A place not made yet is named under the nearest
// folder that is there, resolved, so a link on the way to it is followed now rather than recorded and followed again
// later. null when something on the way is there but cannot be resolved, such as a link that leads nowhere.
export function resolvedPlace(target: string): string | null {
  const rest: string[] = [];
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch (error) {
      if (!missing(error) || path.dirname(current) === current) return null;
      try {
        fs.lstatSync(current);
        return null;
      } catch (entryError) {
        if (!missing(entryError)) return null;
      }
      rest.unshift(path.basename(current));
    }
  }
}

export function sameResolvedDirectory(candidate: string, base: string): boolean {
  const resolvedCandidate = resolvedPlace(candidate);
  const resolvedBase = resolvedPlace(base);
  if (resolvedCandidate === null || resolvedBase === null) return false;
  if (resolvedCandidate === resolvedBase) return true;
  try {
    const a = fs.statSync(resolvedCandidate, { bigint: true });
    const b = fs.statSync(resolvedBase, { bigint: true });
    return a.isDirectory() && b.isDirectory() && a.ino !== 0n && b.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  }
}

function plainStepsBelow(base: string, target: string): boolean {
  const fullBase = path.resolve(base);
  const fullTarget = path.resolve(target);
  const rel = path.relative(fullBase, fullTarget);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return fullTarget === fullBase;
  }
  let current = fullBase;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  }
  return true;
}

// Maps a path spelled beneath root onto base (root's resolved directory), without following any link below root.
// When plainBelow is given, case-only alias matching also requires every segment of the matched prefix below
// plainBelow to be a plain directory so a case-distinct symlink below the pinned home is never normalized away.
export function underResolved(root: string, base: string, place: string, plainBelow?: string): string | null {
  const fullRoot = path.resolve(root);
  const fullPlace = path.resolve(place);
  if (fullPlace === fullRoot) return base;
  const sep = fullRoot.endsWith(path.sep) ? fullRoot : fullRoot + path.sep;
  if (fullPlace.startsWith(sep)) return path.join(base, fullPlace.slice(sep.length));
  // On case-insensitive volumes, accept a letter-case-only difference in the root prefix only after proving that
  // prefix resolves to the exact same directory as base, without resolving any descendant below it.
  if (fullPlace.length === fullRoot.length && fullPlace.toLowerCase() === fullRoot.toLowerCase()) {
    if (plainBelow !== undefined && !plainStepsBelow(plainBelow, fullPlace)) return null;
    return sameResolvedDirectory(fullPlace, base) ? base : null;
  }
  if (fullPlace.length >= sep.length && fullPlace.slice(0, sep.length).toLowerCase() === sep.toLowerCase()) {
    const candidateRoot = fullPlace.slice(0, fullRoot.length);
    if (plainBelow !== undefined && !plainStepsBelow(plainBelow, candidateRoot)) return null;
    return sameResolvedDirectory(candidateRoot, base) ? path.join(base, fullPlace.slice(sep.length)) : null;
  }
  return null;
}
