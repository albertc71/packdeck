import fs from "node:fs";
import path from "node:path";
import { PackReader, packParts, pluginRootOf, type Inventory } from "./plugin-parts.ts";
import { isGone } from "./skills.ts";
import type { PackRecord } from "./types.ts";

// A Claude Code mod is code a plugin loads through the "modules" list of a hooks file
// (https://code.claude.com/docs/en/plugins/mods/overview). Only that declaration is read here: a module is never opened,
// run or changed. What Claude Code loads or refuses is as claude plugin validate 2.1.358 reports it.

export const MOD_WARNING = "A mod is code that Claude Code runs with your own access, not in a sandbox: it can read and change your files, run programs and use the network. Packdeck reads where a mod is declared and does not run, block or change it.";

// Why a library pack's mod is not in a profile's plugin.
export const MOD_LEFT_OUT = "Packdeck writes no mods into a profile's plugin";

// Save keeps a hooks file and not every module it names, so this alone is no fault in the pack.
export const MOD_NOT_HELD = "Packdeck's copy holds no such file";

const MANIFEST = ".claude-plugin/plugin.json";
const HOOKS_FILE = "hooks/hooks.json";
// Claude Code compares these endings case for case.
const CODE_FILE = /\.(?:ts|tsx|jsx|js|mjs|cjs|mts|cts)$/;

export interface Mod {
  plugin: string;
  // The hooks file that declares it, relative to the plugin folder.
  declaredIn: string;
  // The module, relative to the plugin folder, as claude plugin validate lists it. Absent when the entry gives no such path.
  file?: string;
  // The entry as the hooks file writes it, when Packdeck cannot read it.
  declared?: string;
  // Why Packdeck cannot read it; absent for a module that is there.
  problem?: string;
  // Set when nothing says whether there is a mod: the hooks file or folder named by declaredIn could not be read.
  unknown?: true;
  // Set on each of a plugin's mods when it declares several.
  note?: string;
}

export interface PackMod extends Mod {
  packId: string;
  // The plugin folder inside the pack's files, "." for the top.
  root: string;
}

export type ListedMod = PackMod | (Mod & { installPath: string; pluginId: string; state: "on" | "off" | "unknown" });

// A mod as the desktop app lists it: one whose only trouble is that Packdeck's copy does not hold its file is marked, not faulted.
export type ShownMod = ListedMod & { notHeld?: true };

export function shownMod(mod: ListedMod): ShownMod {
  if (mod.problem !== MOD_NOT_HELD) return mod;
  const { problem: _, declared: __, ...held } = mod;
  return { ...held, notHeld: true };
}

export function listedModWords(mod: ListedMod): string {
  return "packId" in mod
    ? `${modWords(mod)} · library pack ${mod.packId}${mod.root === "." ? "" : `, plugin folder ${mod.root}`}`
    : `${modWords(mod)} · installed as ${mod.pluginId}, ${mod.state}, in ${mod.installPath}`;
}

// How one plugin's folder is read, so each caller keeps its own rule for links and folder boundaries.
export interface PluginFolder {
  // A config file's text, why it cannot be read, or null when no file is there.
  config(relative: string): { text: string } | { fault: string } | null;
  // Why relative is not a file Packdeck can see inside the plugin, or null when it is one.
  moduleFault(relative: string): string | null;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

const short = (words: string): string => (words.length > 200 ? `${words.slice(0, 200)}…` : words);

function insidePlugin(relative: string): string | null {
  if (relative.startsWith("/") || /[\0-\x1f]/.test(relative)) return null;
  const file = path.posix.normalize(relative).replace(/\/+$/, "");
  return file === "." || file === ".." || file.startsWith("../") ? null : file;
}

// An entry is a path from the folder of the hooks file that names it.
function modulePath(hooksFile: string, entry: unknown): { file: string } | { problem: string } {
  if (typeof entry !== "string") return { problem: "it is not a path" };
  if (/[\0-\x1f]/.test(entry)) return { problem: "it holds a control character" };
  if (entry.split("/").some((name) => /[\\:]|~\d/.test(name) || (name !== "." && name !== ".." && /[. ]$/.test(name)))) {
    return { problem: "Claude Code refuses a path with a backslash, a colon, a name ending in a dot or a space, or a short name such as NAME~1" };
  }
  if (entry.startsWith("/")) return { problem: "it is a full path, not one inside the plugin" };
  const file = path.posix.join(path.posix.dirname(hooksFile), entry).replace(/\/+$/, "");
  if (file === ".." || file.startsWith("../")) return { problem: "it leaves the plugin folder" };
  if (!CODE_FILE.test(file)) return { problem: "its name does not end in .ts, .tsx, .jsx, .js, .mjs, .cjs, .mts or .cts" };
  return { file };
}

export function pluginMods(folder: PluginFolder, folderName: string): Mod[] {
  let manifest: unknown = null;
  const read = folder.config(MANIFEST);
  if (read && "text" in read) {
    try { manifest = JSON.parse(read.text); } catch { /* Claude Code loads no plugin from it; the plugin's readers report it. */ }
  }
  const named = isObject(manifest) && typeof manifest.name === "string" ? manifest.name.trim() : "";
  const plugin = short(named || folderName);
  const listed = isObject(manifest) ? [manifest.hooks].flat().flatMap((item) => (typeof item === "string" ? insidePlugin(item) ?? [] : [])) : [];
  const mods: Mod[] = [];
  // An unread manifest may name a hooks file of its own.
  if (read && "fault" in read) mods.push({ plugin, declaredIn: MANIFEST, problem: read.fault, unknown: true });
  for (const declaredIn of new Set([HOOKS_FILE, ...listed])) {
    const found = folder.config(declaredIn);
    if (!found) continue;
    if ("fault" in found) {
      mods.push({ plugin, declaredIn, problem: found.fault, unknown: true });
      continue;
    }
    let config: unknown;
    try { config = JSON.parse(found.text); } catch {
      mods.push({ plugin, declaredIn, problem: "it is not valid JSON", unknown: true });
      continue;
    }
    if (!isObject(config) || !Object.hasOwn(config, "modules")) continue;
    const entries = config.modules;
    if (!Array.isArray(entries)) {
      mods.push({ plugin, declaredIn, declared: short(JSON.stringify(entries)), problem: "\"modules\" is not a list" });
      continue;
    }
    for (const entry of entries) {
      const at = modulePath(declaredIn, entry);
      const problem = "problem" in at ? at.problem : folder.moduleFault(at.file);
      mods.push({
        plugin,
        declaredIn,
        ..."file" in at ? { file: at.file } : {},
        ...problem ? { declared: short(JSON.stringify(entry)), problem } : {},
      });
    }
  }
  if (mods.filter((mod) => !mod.unknown).length > 1) {
    for (const mod of mods) if (!mod.unknown) mod.note = "Claude Code loads one mod per plugin and refuses a plugin's second entry";
  }
  return mods;
}

const place = (mod: Mod): string => `${mod.declaredIn === "." ? "the folder" : mod.declaredIn} of the plugin ${mod.plugin}`;

export function modWords(mod: Mod): string {
  if (mod.unknown) return `${place(mod)}, which Packdeck cannot read (${mod.problem}), so it cannot tell whether a mod is declared there`;
  if (!mod.problem) return `mod ${mod.file} of the plugin ${mod.plugin}`;
  return `modules entry ${mod.declared} in ${mod.declaredIn} of the plugin ${mod.plugin}, which Packdeck cannot read: ${mod.problem}`;
}

export function modLeftOut(mod: Mod): { what: string; why: string } {
  if (mod.unknown) return { what: `what ${place(mod)} may declare as a mod`, why: `Packdeck cannot read it: ${mod.problem}` };
  return {
    what: mod.file ? `the mod ${mod.file} of the plugin ${mod.plugin}` : `the modules entry ${mod.declared} of the plugin ${mod.plugin}`,
    why: mod.problem ? `${MOD_LEFT_OUT}, and cannot read this one: ${mod.problem}` : MOD_LEFT_OUT,
  };
}

const reason = (error: unknown): string => (typeof error === "string" ? error : (error as NodeJS.ErrnoException).code ?? "read error");

function packFolder(reader: PackReader, root: string): PluginFolder {
  // Why a file that gave nothing is or may still be there, or null when it is not there.
  const fault = (full: string): string | null => {
    const why = reader.fault(full) ?? reader.linkFault(root, full);
    return why ? reason(why) : null;
  };
  return {
    config(relative) {
      const full = path.join(root, relative);
      const bytes = reader.read(full);
      if (bytes) return { text: bytes.toString("utf8") };
      const why = fault(full);
      return why ? { fault: why } : null;
    },
    moduleFault(relative) {
      const full = path.join(root, relative);
      if (reader.size(full) !== null || reader.read(full)) return null;
      return fault(full) ?? (reader.folder(full) ? "it is a folder" : MOD_NOT_HELD);
    },
  };
}

// One operation that writes every profile's plugin reads each pack once: once is that operation's own object.
const read = new WeakMap<object, Map<string, PackMod[]>>();

// The mods of every plugin folder in Packdeck's copy of a pack. No link is followed.
export function packMods(filesRoot: string, pack: PackRecord, once?: object): PackMod[] {
  return pack.origin === "installed" ? [] : treeMods(filesRoot, pack.id, once);
}

const within = (file: string, folder: string): boolean => folder === "." || file === folder || file.startsWith(`${folder}/`);

// For a list that also names what the pack's part reader could not read. In a plugin folder that reader read, and for a
// file it names, it has said what is lost, so each is named once. It reads only some plugin folders of a pack with skills,
// and of a skill folder with no manifest only its SKILL.md. A folder at or inside a skill's is the skill's content, where
// a switch names what it cannot read.
export function modsBesideParts(filesRoot: string, pack: PackRecord, once?: Inventory): PackMod[] {
  const mods = packMods(filesRoot, pack, once);
  if (!mods.some((mod) => mod.unknown)) return mods;
  const parts = packParts(filesRoot, pack, once);
  const readRoots = new Set(parts.filter(({ root }) => pluginRootOf(filesRoot, root) === root)
    .map(({ root }) => path.relative(filesRoot, root).split(path.sep).join("/") || "."));
  const named = parts.unreadFiles.map(({ file }) => file);
  const skills = pack.skills.map(({ directory }) => path.relative(filesRoot, directory).split(path.sep).join("/") || ".");
  return mods.filter((mod) => {
    if (!mod.unknown) return true;
    // A folder that could not be searched has its own path in both, and a file named inside it names it too.
    const folder = mod.declaredIn === mod.root;
    if (folder && skills.some((skill) => within(mod.root, skill))) return false;
    const at = folder ? mod.root : path.posix.join(mod.root, mod.declaredIn);
    return (folder || !readRoots.has(mod.root)) && !named.some((place) => within(at, place) || (folder && within(place, at)));
  });
}

// The same for any copy of a pack's files, such as a staged draft's.
export function treeMods(filesRoot: string, packId: string, once?: object): PackMod[] {
  const known = once && read.get(once)?.get(filesRoot);
  if (known) return known;
  const reader = new PackReader(filesRoot);
  const mods: PackMod[] = [];
  const packName = packId.split("/").at(-1)!;
  const relative = (folder: string) => path.relative(reader.filesRoot, folder).split(path.sep).join("/") || ".";
  const unsearched = (folder: string, problem: string) => {
    const root = relative(folder);
    mods.push({ packId, root, plugin: packName, declaredIn: root, problem, unknown: true });
  };
  const visit = (folder: string): void => {
    const entries = reader.listFolder(folder);
    if (entries === null) {
      const error = reader.unlistedError(folder);
      if (error && !isGone(error)) unsearched(folder, reason(error));
      return;
    }
    if (entries.some((entry) => entry.name === "hooks" || entry.name === ".claude-plugin")) {
      const name = folder === reader.filesRoot ? packName : path.basename(folder);
      for (const mod of pluginMods(packFolder(reader, folder), name)) mods.push({ packId, root: relative(folder), ...mod });
    }
    for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) visit(full);
      // hooks and .claude-plugin links are named when their folder's configs are read.
      else if (entry.isSymbolicLink() && entry.name !== "hooks" && entry.name !== ".claude-plugin" && [MANIFEST, HOOKS_FILE].some((file) => fs.existsSync(path.join(full, file)))) {
        unsearched(full, "it is a link, which Packdeck does not follow");
      }
    }
  };
  visit(reader.filesRoot);
  if (once) read.set(once, (read.get(once) ?? new Map()).set(filesRoot, mods));
  return mods;
}
