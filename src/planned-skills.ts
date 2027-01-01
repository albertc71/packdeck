import fs from "node:fs";
import path from "node:path";
import { DISK, folderRoutes, type FolderView } from "./returned-skills.ts";

export type PlannedFile = { bytes: Buffer } | { from: string; size: number };
// Undefined leaves a plugin alone. Null removes it. Even an empty map replaces its old contents.
export type PluginPlan = () => ReadonlyMap<string, PlannedFile> | null | undefined;
export type PlannedSkills = FolderView & { file(place: string): PlannedFile; replaces(real: string): boolean };

type Item = ReturnType<FolderView["list"]>[number];
type Folder = Map<string, Item>;
const fold = (place: string) => place.normalize("NFC").toLowerCase();

// Compare the publication entry itself, never its target: a link may even point to a different volume.
// For a new plugin, check the existing folder in which the writer will create it.
function ignoresCase(place: string): boolean {
  const actual = fs.lstatSync(place, { bigint: true, throwIfNoEntry: false });
  if (!actual) return path.dirname(place) !== place && ignoresCase(path.dirname(place));
  const name = path.basename(place);
  const other = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
  if (name === other) return false;
  const alias = fs.lstatSync(path.join(path.dirname(place), other), { bigint: true, throwIfNoEntry: false });
  return !!alias && actual.ino !== 0n && actual.dev === alias.dev && actual.ino === alias.ino;
}
const item = (name: string, folder: boolean): Item => ({ name, isDirectory: () => folder, isFile: () => !folder, isSymbolicLink: () => false });
const missing = (place: string) => Object.assign(new Error(`No planned entry at ${place}`), { code: "ENOENT" });

// Each key names the entry replaced by publication, with its parents resolved. A link at the entry itself
// disappears. The target it used to lead to remains on disk, visible through any other route.
export function withPlannedPlugins(plans: ReadonlyMap<string, PluginPlan>): PlannedSkills {
  const aliases = new Map<string, string>();
  const key = (place: string) => aliases.size ? aliases.get(fold(place)) ?? place : place;
  const pending = new Map<string, PluginPlan>();
  const under = new Map<string, string[]>();
  const nodes = new Map<string, Folder | PlannedFile | null>();
  for (const [place, plan] of plans) {
    const parent = path.dirname(place);
    if (ignoresCase(place)) {
      aliases.set(fold(parent), parent);
      aliases.set(fold(place), place);
    }
    pending.set(place, plan);
    const entries = under.get(parent) ?? [];
    entries.push(place);
    under.set(parent, entries);
  }

  // Only a scan or a link reaching a plugin needs its files. Index each directory once, including nested skills.
  const planned = (place: string) => {
    const at = key(place);
    const plan = pending.get(at);
    if (plan) {
      let files: ReturnType<PluginPlan>;
      try { files = plan(); }
      catch (cause) {
        // ENOENT while drafting a plugin is not evidence that an entry in that plugin will be absent.
        throw new Error(`Cannot preview ${place}`, { cause });
      }
      pending.delete(at);
      if (files === null) nodes.set(at, null);
      else if (files) {
        const root: Folder = new Map();
        const folded = aliases.has(fold(at));
        nodes.set(at, root);
        for (const [rel, file] of files) {
          const parts = rel.split("/");
          let parent = root;
          let current = at;
          for (const [i, name] of parts.entries()) {
            if (!name || name === "." || name === ".." || name.includes(path.sep)) throw new Error(`Invalid plugin entry ${rel}`);
            current = path.join(current, name);
            if (folded) {
              if (key(current) !== current) throw new Error(`Conflicting plugin entry ${rel}`);
              aliases.set(fold(current), current);
            }
            const folder = i < parts.length - 1;
            const existing = nodes.get(current);
            if (existing) {
              if (!folder || !(existing instanceof Map)) throw new Error(`Conflicting plugin entry ${rel}`);
              parent = existing;
              continue;
            }
            parent.set(name, item(name, folder));
            if (folder) parent = new Map();
            nodes.set(current, folder ? parent : file);
          }
        }
      }
    }
    return nodes.get(at);
  };
  const at = (place: string) => {
    const node = planned(place);
    if (node) return { node, spelling: key(place) };
    if (node === null || nodes.has(key(path.dirname(place)))) throw missing(place);
    const stat = fs.lstatSync(place);
    return { stat, link: stat.isSymbolicLink() ? fs.readlinkSync(place) : undefined };
  };
  const routes = folderRoutes(at, (real) => {
    const { node, stat } = at(real);
    return stat ?? item(path.basename(real), node instanceof Map);
  });
  const file = (place: string): PlannedFile => {
    const real = routes.real(place);
    const { node, stat } = at(real);
    if (node && !(node instanceof Map)) return node;
    if (!stat?.isFile()) throw new Error(`${place} is not a regular file`);
    return { from: real, size: stat.size };
  };
  return {
    ...routes,
    file,
    replaces: (real) => nodes.has(key(real)),
    textAt(place) {
      const entry = file(place);
      return "bytes" in entry ? entry.bytes : entry.from;
    },
    list(place) {
      const real = routes.real(place);
      const node = planned(real);
      if (node instanceof Map) return [...node.values()];
      if (node) throw Object.assign(new Error(`${real} is not a directory`), { code: "ENOTDIR" });
      const entries = DISK.list(real);
      const changes = under.get(key(real));
      if (!changes) return entries;
      const merged = new Map(entries.map((entry) => [key(path.join(real, entry.name)), entry]));
      for (const changed of changes) {
        const next = planned(changed);
        const name = path.basename(changed);
        if (next === null) merged.delete(changed);
        else if (next) merged.set(changed, item(name, true));
      }
      return [...merged.values()];
    },
  };
}
