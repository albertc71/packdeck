import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { unopenedInSkillsFolder, type ClosedFolder } from "./closed-folders.ts";
import { HARNESSES, type HarnessSpec } from "./harness-registry.ts";
import { insideSource, pathsOverlap, routeLeaf } from "./paths.ts";
import { resolveLinks } from "./resolve-links.ts";
import { PackdeckError } from "./store.ts";
import type { Homes, SkillRoot } from "./types.ts";

type Folder = { path: string; switch: "quarantine" };
export interface Manifest {
  id: string;
  name: string;
  skills: Folder[];
  hooks: Folder[];
  agents: Folder[];
  reload: string;
  logo?: string | null;
}

function fields(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PackdeckError("expected an Agent manifest or folder object");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new PackdeckError(`unknown Agent field ${key}; manifests are data only`);
  return value as Record<string, unknown>;
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) throw new PackdeckError(`invalid Agent ${name}`);
  return value;
}

export function parseManifest(value: unknown): Manifest {
  const record = fields(value, ["id", "name", "skills", "hooks", "agents", "reload", "logo"]);
  const id = text(record.id, "id", 48);
  if (!/^[a-z][a-z0-9-]*$/.test(id) || /^(all|agents|config-agents|gemini|cursor-system|kimi-code|con|prn|aux|nul|com\d|lpt\d|constructor|prototype)$/.test(id) || HARNESSES.some((spec) => spec.id === id)) {
    throw new PackdeckError(`Agent id ${id} is reserved or invalid; choose a new lowercase id`);
  }
  const folders = (key: string): Folder[] => {
    const list = record[key];
    if (key !== "skills" && list === undefined) return [];
    if (!Array.isArray(list) || list.length > 32 || (key === "skills" && !list.length)) throw new PackdeckError(`Agent ${key} needs a list of folders`);
    return list.map((item) => {
      const folder = fields(item, ["path", "switch"]);
      if (folder.switch !== "quarantine") throw new PackdeckError("a data manifest can only switch folders by quarantine, not settings or code");
      return { path: text(folder.path, "folder", 4096), switch: "quarantine" };
    });
  };
  const { logo } = record;
  if (logo != null && typeof logo !== "string") throw new PackdeckError("an Agent logo must be an image or public https link");
  return { id, name: text(record.name, "name", 80), reload: text(record.reload, "reload hint", 240), skills: folders("skills"), hooks: folders("hooks"), agents: folders("agents"), ...(typeof logo === "string" ? { logo } : {}) };
}

export const manifestRootId = (id: string, index: number) => `agent-${id}-${index}`;

function folderPath(name: string, home: string): string {
  if (name.split(/[\\/]/).includes("..")) throw new PackdeckError(`Agent paths must not use ..: ${name}`);
  if (!name.startsWith("~/") && !path.isAbsolute(name)) throw new PackdeckError(`expected ~/ or an absolute path: ${name}`);
  const dir = name.startsWith("~/") ? path.resolve(home, name.slice(2)) : path.resolve(name);
  if (dir === home || !insideSource(dir, home)) throw new PackdeckError(`${name} must be below the home folder`);
  return dir;
}

// The folders that hold what a manifest names. A path that resolveManifest refuses as written has none.
export function manifestParents(manifest: Manifest, homes: Homes): string[] {
  const home = path.resolve(homes.userHome ?? os.homedir());
  return [...manifest.skills, ...manifest.hooks, ...manifest.agents].flatMap((folder) => {
    try { return [path.dirname(folderPath(folder.path, home))]; } catch { return []; }
  });
}

// Per-root access failures along a manifest's plain skill-folder routes below home, for when resolveManifest fails.
// Links, missing folders and overlaps with the Packdeck library are ignored rather than opened.
export function manifestUnopenedRoots(manifest: Manifest, homes: Homes): Map<string, ClosedFolder> {
  const home = path.resolve(homes.userHome ?? os.homedir());
  const fold = process.platform === "win32" || process.platform === "darwin";
  const norm = (value: string) => (fold ? path.resolve(value).toLowerCase() : path.resolve(value));
  const packdeck = norm(homes.packdeck);
  const found = new Map<string, ClosedFolder>();
  manifest.skills.forEach((entry, index) => {
    let dir: string;
    try { dir = folderPath(entry.path, home); } catch { return; }
    const candidate = norm(dir);
    if (insideSource(candidate, packdeck) || insideSource(packdeck, candidate)) return;
    const unopened = unopenedInSkillsFolder(dir, false, home);
    if (unopened) found.set(manifestRootId(manifest.id, index), unopened);
  });
  return found;
}

// Validate on every use, not just on registration. A previously safe folder can become a link between launches.
export function resolveManifest(manifest: Manifest, homes: Homes, existing: SkillRoot[]) {
  const home = path.resolve(homes.userHome ?? os.homedir());
  const seen: string[] = [];
  const stamps: string[] = [];
  const folder = (entry: Folder) => {
    const name = entry.path;
    const dir = folderPath(name, home);
    const info = routeLeaf(dir, home);
    if (!info?.isDirectory() || !path.relative(resolveLinks(home), resolveLinks(dir))) throw new PackdeckError(`${name} must exist as a plain folder without links`);
    if (pathsOverlap(dir, homes.packdeck)) throw new PackdeckError(`${name} overlaps the Packdeck library`);
    if (seen.some((other) => pathsOverlap(dir, other))) throw new PackdeckError(`${name} overlaps another Agent folder`);
    seen.push(dir);
    stamps.push(`${info.dev}:${info.ino}:${info.birthtimeNs}`);
    return dir;
  };
  const roots = manifest.skills.map((entry, index): SkillRoot => {
    const dir = folder(entry);
    const shared = existing.find((root) => pathsOverlap(dir, root.path));
    if (shared) {
      if (path.resolve(shared.path) !== dir || shared.system || shared.custom || shared.manifest) throw new PackdeckError(`${dir} overlaps another skill folder`);
      return { ...shared, harnesses: [...(shared.harnesses ?? []), manifest.id] };
    }
    return { id: manifestRootId(manifest.id, index), path: dir, harnesses: [manifest.id], configHarnesses: [], manifest: true, manifestHome: home };
  });
  const reads = roots.map((root) => root.id);
  const spec: HarnessSpec = {
    manifest: true, id: manifest.id, label: manifest.name, display: manifest.name, short: manifest.name, infinitary: false,
    reads, own: roots.filter((root) => root.manifest).map((root) => root.id), configRoots: [],
    hooks: manifest.hooks.map(folder), agents: manifest.agents.map(folder), reload: manifest.reload, profile: "none", restore: "quarantine",
  };
  return { spec, roots, stamps };
}
