import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";
import type { Profile } from "./types.ts";

export const BINDINGS_FILE = "bindings.json";

export interface FolderBinding {
  directory: string;
  profile: string;
  updatedAt: string;
}

export interface BindingsFile {
  version: 1;
  bindings: FolderBinding[];
}

export interface BindingView extends FolderBinding {
  exists: boolean;
  profileExists: boolean;
  active: boolean;
}

interface PathOptions {
  userHome?: string;
  platform?: NodeJS.Platform;
}

function stripTrailingSeparators(value: string, sep: string, root: string): string {
  if (value === root) return value;
  let end = value.length;
  while (end > root.length && (value[end - 1] === sep || value[end - 1] === "/")) {
    end -= 1;
  }
  return value.slice(0, end);
}

function pathApi(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function caseFolded(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "darwin";
}

function expandHome(raw: string, userHome: string): string {
  if (raw === "~") return userHome;
  if (/^~[\\/]/.test(raw)) return path.join(userHome, raw.slice(2));
  return raw;
}

function realpathNearest(target: string, platform: NodeJS.Platform): string {
  const api = pathApi(platform);
  if (platform !== process.platform) return target;
  try {
    return fs.realpathSync(target);
  } catch {
    const suffix: string[] = [];
    let current = target;
    while (true) {
      const parent = api.dirname(current);
      if (parent === current) return target;
      suffix.unshift(api.basename(current));
      current = parent;
      try {
        const real = fs.realpathSync(current);
        return api.join(real, ...suffix);
      } catch {
        // Keep walking up until an existing ancestor can be resolved.
      }
    }
  }
}

export function canonicalizeDirectory(
  rawDir: string,
  options: PathOptions & { requireExists?: boolean } = {},
): string {
  if (typeof rawDir !== "string") throw new PackdeckError("directory path must be text");
  const trimmed = rawDir.trim();
  if (!trimmed) throw new PackdeckError("Enter a directory path.");
  if (/[\0\r\n]/.test(trimmed)) throw new PackdeckError("directory path cannot contain null or newline characters");
  const platform = options.platform ?? process.platform;
  const api = pathApi(platform);
  const expanded = expandHome(trimmed, options.userHome ?? os.homedir());
  const resolved = stripTrailingSeparators(api.resolve(expanded), api.sep, api.parse(api.resolve(expanded)).root);
  if (options.requireExists) {
    if (platform === process.platform) {
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new PackdeckError(`directory not found: ${resolved}`);
        }
        throw new PackdeckError(`cannot access directory ${resolved}${code ? ` (${code})` : ""}`);
      }
      if (!stat.isDirectory()) throw new PackdeckError(`not a directory: ${resolved}`);
      const real = fs.realpathSync(resolved);
      return stripTrailingSeparators(real, api.sep, api.parse(real).root);
    }
    return resolved;
  }
  const real = realpathNearest(resolved, platform);
  return stripTrailingSeparators(real, api.sep, api.parse(real).root);
}

export function directoryKey(dir: string, platform: NodeJS.Platform = process.platform): string {
  const api = pathApi(platform);
  const resolved = api.resolve(dir);
  const normalized = stripTrailingSeparators(resolved, api.sep, api.parse(resolved).root);
  return caseFolded(platform) ? normalized.toLowerCase() : normalized;
}

export function isWithinDirectory(
  target: string,
  ancestor: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const api = pathApi(platform);
  const full = stripTrailingSeparators(api.resolve(target), api.sep, api.parse(api.resolve(target)).root);
  const base = stripTrailingSeparators(api.resolve(ancestor), api.sep, api.parse(api.resolve(ancestor)).root);
  const fullRoot = api.parse(full).root;
  const baseRoot = api.parse(base).root;
  const fold = caseFolded(platform);
  if ((fold ? fullRoot.toLowerCase() : fullRoot) !== (fold ? baseRoot.toLowerCase() : baseRoot)) {
    return false;
  }
  const rest = full.slice(fullRoot.length);
  const within = base.slice(baseRoot.length);
  const cmpRest = fold ? rest.toLowerCase() : rest;
  const cmpWithin = fold ? within.toLowerCase() : within;
  return cmpWithin === "" || cmpRest === cmpWithin || cmpRest.startsWith(cmpWithin + api.sep);
}

export function bindingsFilePath(home: string): string {
  return path.join(home, BINDINGS_FILE);
}

function assertBindingsFileSafe(home: string): string {
  const file = bindingsFilePath(home);
  const homeStat = fs.lstatSync(home, { throwIfNoEntry: false });
  if (homeStat && homeStat.isSymbolicLink()) {
    throw new PackdeckError("the Packdeck home folder must not be a link");
  }
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) {
    throw new PackdeckError(`${BINDINGS_FILE} must be a plain file, not a link or folder`);
  }
  return file;
}

function isValidBindingEntry(value: unknown): value is FolderBinding {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.directory === "string" &&
    entry.directory.trim().length > 0 &&
    !/[\0\r\n]/.test(entry.directory) &&
    typeof entry.profile === "string" &&
    entry.profile.trim().length > 0 &&
    !/[\0\r\n]/.test(entry.profile) &&
    typeof entry.updatedAt === "string"
  );
}

export function loadBindings(home: string): BindingsFile {
  const file = assertBindingsFileSafe(home);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { version: 1, bindings: [] };
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PackdeckError(`${BINDINGS_FILE} is not valid JSON; fix or remove it in the Packdeck folder`);
  }
  const doc = parsed as { version?: unknown; bindings?: unknown } | null;
  if (!doc || typeof doc !== "object" || doc.version !== 1 || !Array.isArray(doc.bindings)) {
    throw new PackdeckError(`${BINDINGS_FILE} is not a folder bindings file this version reads`);
  }
  if (!doc.bindings.every(isValidBindingEntry)) {
    throw new PackdeckError(`${BINDINGS_FILE} contains an invalid binding entry; fix or remove it in the Packdeck folder`);
  }
  return {
    version: 1,
    bindings: doc.bindings.map((item) => ({
      directory: item.directory,
      profile: item.profile,
      updatedAt: item.updatedAt,
    })),
  };
}

function sortBindings(bindings: readonly FolderBinding[]): FolderBinding[] {
  return [...bindings].sort((left, right) =>
    left.directory < right.directory ? -1 : left.directory > right.directory ? 1 : 0,
  );
}

export function saveBindings(home: string, data: BindingsFile): void {
  const file = assertBindingsFileSafe(home);
  fs.mkdirSync(home, { recursive: true });
  const payload: BindingsFile = {
    version: 1,
    bindings: sortBindings(data.bindings),
  };
  atomicWrite(file, JSON.stringify(payload, null, 2) + "\n", undefined, () => {
    assertBindingsFileSafe(home);
  });
}

export function resolveBindingFromList(
  bindings: readonly FolderBinding[],
  rawDir: string,
  options: PathOptions = {},
): FolderBinding | null {
  const platform = options.platform ?? process.platform;
  const target = canonicalizeDirectory(rawDir, { ...options, requireExists: false });
  const api = pathApi(platform);
  const rawResolved = stripTrailingSeparators(
    api.resolve(expandHome(rawDir.trim(), options.userHome ?? os.homedir())),
    api.sep,
    api.parse(api.resolve(expandHome(rawDir.trim(), options.userHome ?? os.homedir()))).root,
  );
  let best: FolderBinding | null = null;
  let bestLen = -1;
  let bestKey = "";
  for (const binding of bindings) {
    const bindingCanonical = canonicalizeDirectory(binding.directory, { ...options, requireExists: false });
    const matches =
      isWithinDirectory(target, bindingCanonical, platform) ||
      isWithinDirectory(rawResolved, binding.directory, platform);
    if (!matches) continue;
    const key = directoryKey(bindingCanonical, platform);
    if (key.length > bestLen || (key.length === bestLen && key < bestKey)) {
      best = binding;
      bestLen = key.length;
      bestKey = key;
    }
  }
  return best;
}

export function setBinding(
  home: string,
  rawDir: string,
  profileName: string,
  profiles: readonly Profile[],
  options: PathOptions & { now?: () => string } = {},
): { binding: FolderBinding; previousProfile: string | null; bindings: FolderBinding[] } {
  const platform = options.platform ?? process.platform;
  if (!profiles.some((item) => item.name === profileName)) {
    throw new PackdeckError(`no profile ${profileName}`);
  }
  const directory = canonicalizeDirectory(rawDir, { ...options, requireExists: true });
  const key = directoryKey(directory, platform);
  const current = loadBindings(home);
  let previousProfile: string | null = null;
  const updatedAt = (options.now ?? (() => new Date().toISOString()))();
  const binding: FolderBinding = { directory, profile: profileName, updatedAt };
  const next: FolderBinding[] = [];
  for (const entry of current.bindings) {
    const entryKey = directoryKey(canonicalizeDirectory(entry.directory, { ...options, requireExists: false }), platform);
    const rawKey = directoryKey(entry.directory, platform);
    if (entryKey === key || rawKey === key) {
      previousProfile = entry.profile;
      continue;
    }
    next.push(entry);
  }
  next.push(binding);
  const sorted = sortBindings(next);
  saveBindings(home, { version: 1, bindings: sorted });
  return { binding, previousProfile, bindings: sorted };
}

export function removeBinding(
  home: string,
  rawDir: string,
  options: PathOptions = {},
): { removed: FolderBinding; bindings: FolderBinding[] } {
  const platform = options.platform ?? process.platform;
  const canonical = canonicalizeDirectory(rawDir, { ...options, requireExists: false });
  const canonicalKey = directoryKey(canonical, platform);
  const api = pathApi(platform);
  const rawResolved = stripTrailingSeparators(
    api.resolve(expandHome(rawDir.trim(), options.userHome ?? os.homedir())),
    api.sep,
    api.parse(api.resolve(expandHome(rawDir.trim(), options.userHome ?? os.homedir()))).root,
  );
  const rawKey = directoryKey(rawResolved, platform);
  const current = loadBindings(home);
  const index = current.bindings.findIndex((entry) => {
    const entryCanonicalKey = directoryKey(canonicalizeDirectory(entry.directory, { ...options, requireExists: false }), platform);
    const entryRawKey = directoryKey(entry.directory, platform);
    return entryCanonicalKey === canonicalKey || entryRawKey === canonicalKey || entryRawKey === rawKey;
  });
  if (index === -1) {
    throw new PackdeckError(`no folder binding for ${canonical}`);
  }
  const removed = current.bindings[index];
  const remaining = current.bindings.filter((_, i) => i !== index);
  saveBindings(home, { version: 1, bindings: remaining });
  return { removed, bindings: sortBindings(remaining) };
}

function directoryExists(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function toBindingView(binding: FolderBinding, profiles: readonly Profile[]): BindingView {
  const matched = profiles.find((item) => item.name === binding.profile);
  return {
    ...binding,
    exists: directoryExists(binding.directory),
    profileExists: Boolean(matched),
    active: Boolean(matched?.on),
  };
}

export function listBindingViews(home: string, profiles: readonly Profile[]): BindingView[] {
  return sortBindings(loadBindings(home).bindings).map((binding) => toBindingView(binding, profiles));
}

export function prepareBindingProfileRename(
  home: string,
  oldName: string,
  newName: string,
): { changed: boolean; next: BindingsFile } {
  const current = loadBindings(home);
  let changed = false;
  const bindings = current.bindings.map((entry) => {
    if (entry.profile !== oldName) return entry;
    changed = true;
    return { ...entry, profile: newName };
  });
  return { changed, next: { version: 1, bindings } };
}

export function prepareBindingProfileDelete(
  home: string,
  profileName: string,
): { changed: boolean; next: BindingsFile } {
  const current = loadBindings(home);
  const bindings = current.bindings.filter((entry) => entry.profile !== profileName);
  return { changed: bindings.length !== current.bindings.length, next: { version: 1, bindings } };
}

export function readBindingsReadOnly(
  home: string,
  profiles: readonly Profile[],
): BindingView[] {
  return listBindingViews(home, profiles);
}

export function resolveBindingReadOnly(
  home: string,
  profiles: readonly Profile[],
  rawDir: string,
  options: PathOptions = {},
): { directory: string; binding: BindingView | null } {
  const directory = canonicalizeDirectory(rawDir, { ...options, requireExists: false });
  const bindings = loadBindings(home).bindings;
  const matched = resolveBindingFromList(bindings, rawDir, options);
  return { directory, binding: matched ? toBindingView(matched, profiles) : null };
}
