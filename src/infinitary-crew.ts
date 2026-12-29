import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CREW_ROOTS, CREW_UNKNOWN, type CrewSource, type CrewState, type CrewCopy, type CrewBadge, type CrewConfig } from "./crew-reader-contract.ts";
import { resolveLinks } from "./resolve-links.ts";

const CHANNEL = "inf:settings:personal-resources:get";
const EXCLUDED = "infinitary-axi";
const otherParts = new Set([".claude-plugin", "commands", "agents", "hooks", ".mcp.json", ".lsp.json", "output-styles", "workflows", "themes", "monitors", "bin", "settings.json", ".git", "node_modules"]);
const manifestFile = ".claude-plugin/plugin.json";

function names(dir: string): string[] {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}
function realPath(file: string): string | null {
  try { return resolveLinks(file); } catch { return null; }
}
function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function json(file: string): Record<string, unknown> {
  try { return record(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return {}; }
}

// Everything the crew's choice reads, each file and folder at most once, so one refresh can ask about many cards.
function crewDisk() {
  const once = <T>(read: (file: string) => T) => {
    const seen = new Map<string, T>();
    return (file: string): T => {
      if (!seen.has(file)) seen.set(file, read(file));
      return seen.get(file)!;
    };
  };
  const real = once(realPath);
  return {
    names: once(names), json: once(json), isFile: once(isFile), readable: once(readable),
    inside(root: string, file: string): boolean {
      const from = real(root), to = real(file);
      if (from === null || to === null) return false;
      const relative = path.relative(from, to);
      return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    },
  };
}
type CrewDisk = ReturnType<typeof crewDisk>;

function localNames(disk: CrewDisk, root: string, fileExists: (file: string) => boolean) {
  return disk.names(root).filter((name) => !name.startsWith(".")).flatMap((name) => {
    const dir = path.join(root, name);
    return fileExists(path.join(dir, "SKILL.md")) ? [{ name, dir }] : [];
  });
}
function readable(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 128 * 1024) return false;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.size > 128 * 1024) return false;
      const buffer = Buffer.allocUnsafe(current.size);
      let offset = 0;
      while (offset < current.size) {
        const n = fs.readSync(fd, buffer, offset, current.size - offset, null);
        if (n === 0) break;
        offset += n;
      }
      return true;
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}
const safeName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$/.test(value) && !value.includes("..");

function pluginAt(disk: CrewDisk, id: string, root: string, on: Record<string, unknown>, saved: boolean, fileExists: (file: string) => boolean): CrewCopy[] {
  if (!safeName(id)) return [];
  const file = path.join(root, manifestFile);
  const manifest = disk.inside(root, file) ? disk.json(file) : {};
  const setting = Object.hasOwn(on, id) ? on[id] : undefined;
  // In 0.8.18, a folder in skills-dir is on unless explicitly disabled, regardless of its manifest default.
  if (setting === false || (setting === undefined && !saved && manifest.defaultEnabled === false)) return [];
  const name = safeName(manifest.name) ? manifest.name : id.split("@")[0];
  const declared = typeof manifest.skills === "string" ? [manifest.skills] : Array.isArray(manifest.skills) ? manifest.skills : [];
  const found = new Map<string, string>();
  for (const entry of ["skills", ...declared]) {
    if (typeof entry !== "string") continue;
    const rel = path.posix.normalize(entry.replaceAll("\\", "/"));
    const first = rel.split("/")[0];
    if (!first || first === "." || first === ".." || otherParts.has(first) || /^[a-z]:/i.test(first)) continue;
    const dir = path.join(root, rel);
    if (!disk.inside(root, dir)) continue;
    const skills = fileExists(path.join(dir, "SKILL.md")) ? [{ name: path.basename(dir), dir }] : localNames(disk, dir, fileExists);
    for (const skill of skills) {
      if (!found.has(skill.name) && disk.inside(root, skill.dir) && disk.inside(root, path.join(skill.dir, "SKILL.md"))) found.set(skill.name, skill.dir);
    }
  }
  if (!found.size && fileExists(path.join(root, "SKILL.md")) && disk.inside(root, path.join(root, "SKILL.md"))) found.set(name, root);
  return [...found].map(([skill, dir]) => ({ name: skill, dir, folder: dir === root ? root : path.dirname(dir), plugin: { id, name } }));
}

// Parity with Infinitary 0.8.18's personalResources, skillFolders and turnedOnClaudePlugins.
// The cap and duplicate choice happen before the file is read, so a rejected file does not free its slot or expose a second personal copy.
export function readCrewSkills(home: string): Map<string, CrewCopy> {
  return crewScanner(home)();
}

// Answers what the crew reads, and what it would read with some folders gone, from one reading of the disk. Keep one no
// longer than a refresh.
export function crewScanner(home: string) {
  let reading: ReturnType<typeof readCrewHome> | undefined;
  return (without: ReadonlySet<string> = new Set()) => selectSkills(reading ??= readCrewHome(home), without);
}

function readCrewHome(home: string) {
  const disk = crewDisk();
  const claude = path.join(home, ".claude");
  const roots = [path.join(home, ".agents", "skills"), path.join(claude, "skills")];
  const personal = roots.flatMap((root, index) => localNames(disk, root, disk.isFile)
    .map((skill) => ({ ...skill, folder: CREW_ROOTS[index], file: path.resolve(skill.dir, "SKILL.md") })));
  const enabled = record(disk.json(path.join(claude, "settings.json")).enabledPlugins);
  const catalog = disk.json(path.join(claude, "plugins", "installed_plugins.json"));
  const plugins: Array<{ id: string; root: string; saved: boolean; at: string; copies?: CrewCopy[] }> = [];
  if (catalog.version === 2) for (const [id, entries] of Object.entries(record(catalog.plugins))) {
    const user = Array.isArray(entries) && entries.map(record).find((entry) => entry.scope === "user" && typeof entry.installPath === "string");
    if (user) plugins.push({ id, root: user.installPath as string, saved: false, at: path.resolve(user.installPath as string) });
  }
  for (const folder of disk.names(roots[1])) {
    const root = path.join(roots[1], folder);
    const file = path.join(root, manifestFile);
    if (folder.startsWith(".") || disk.isFile(path.join(root, "SKILL.md")) || !disk.isFile(file) || !disk.inside(root, file)) continue;
    const name = disk.json(file).name;
    plugins.push({ id: `${typeof name === "string" ? name : folder}@skills-dir`, root, saved: true, at: path.resolve(root) });
  }
  plugins.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { disk, personal, enabled, plugins };
}

const within = (dir: string, file: string) => file === dir || file.startsWith(dir + path.sep);

function selectSkills({ disk, personal, enabled, plugins }: ReturnType<typeof readCrewHome>, without: ReadonlySet<string>): Map<string, CrewCopy> {
  const gone = [...without];
  const removed = (file: string) => gone.some((dir) => within(dir, file));
  const read = (skill: CrewCopy) => disk.readable(path.join(skill.dir, "SKILL.md"));
  const first = new Map<string, CrewCopy>();
  for (const { name, dir, folder, file } of personal) {
    if (name !== EXCLUDED && !first.has(name) && !removed(file)) first.set(name, { name, dir, folder });
  }
  const selected = new Map([...first].slice(0, 256).filter(([, skill]) => read(skill)));
  for (const plugin of plugins) {
    if (removed(plugin.at)) continue;
    // Only a folder gone from inside the plugin changes what it holds.
    const copies = gone.some((dir) => within(plugin.at, dir))
      ? pluginAt(disk, plugin.id, plugin.root, enabled, plugin.saved, (file) => !removed(path.resolve(file)) && disk.isFile(file))
      : plugin.copies ??= pluginAt(disk, plugin.id, plugin.root, enabled, plugin.saved, disk.isFile);
    for (const skill of copies) if (skill.name !== EXCLUDED && !selected.has(skill.name) && read(skill)) selected.set(skill.name, skill);
  }
  return selected;
}

export function infinitaryDataFolder(home: string, env: NodeJS.ProcessEnv, platform = process.platform): string {
  const data = platform === "darwin" ? path.join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || path.join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
  return path.join(data, "infinitary");
}

export function crewSource(config?: CrewConfig): CrewSource {
  return config?.settings.source === "ask-infinitary" ? "ask-infinitary" : "your-word";
}

export function crewState(config: CrewConfig | undefined, home: string, env: NodeJS.ProcessEnv): CrewState {
  if (!config?.enabled) return "hidden";
  if (crewSource(config) === "your-word") return "on";
  try {
    const search = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1];
    const bin = process.platform === "win32" ? "infinitary-axi.exe" : "infinitary-axi";
    const executable = search?.split(path.delimiter).filter((dir) => path.isAbsolute(dir)).map((dir) => path.join(dir, bin)).find((file) => {
      try { fs.accessSync(file, fs.constants.X_OK); return isFile(file); } catch { return false; }
    });
    if (!executable) return "unknown";
    const result = spawnSync(executable, ["api", CHANNEL, "--json"], { cwd: home, env, encoding: "utf8", timeout: 1500, killSignal: "SIGKILL", maxBuffer: 16 * 1024, windowsHide: true });
    if (result.error || result.status !== 0) return "unknown";
    const { channel, value } = record(JSON.parse(result.stdout));
    if (channel === CHANNEL && typeof value === "boolean") return value ? "on" : "off";
  } catch { /* No usable answer is not the same as Off. */ }
  return "unknown";
}

export function crewBadge(state: CrewState, winner: CrewCopy | undefined, name: string, home: string, dir?: string): CrewBadge | undefined {
  if (state === "hidden") return;
  if (state === "unknown") return { text: "Infinitary crew: switch unknown", detail: CREW_UNKNOWN };
  if (state === "off") return { text: "Infinitary crew: not read", detail: "Infinitary's Global instructions and skills is off." };
  if (winner) return { text: `Infinitary crew: ${dir && path.resolve(dir) === path.resolve(winner.dir) ? "reads this copy" : `reads the copy in ${winner.folder}`}`, detail: winner.dir };
  let detail = "No eligible copy by this name in the crew's home folders or enabled Claude Code plugins.";
  if (name === EXCLUDED) detail = "Infinitary only serves this command skill to the person.";
  else if (name.startsWith(".")) detail = "Infinitary skips dot folders in its personal skill roots.";
  else if (dir && CREW_ROOTS.some((root) => path.resolve(path.dirname(dir)) === path.resolve(home, root.slice(2)))) {
    try {
      const file = path.join(dir, "SKILL.md");
      if (fs.statSync(file).size > 128 * 1024) detail = "Infinitary skips SKILL.md files over 128 KiB.";
      else detail = "This name is outside the first 256 personal names, or the chosen SKILL.md could not be read.";
    } catch { detail = "The crew could not find SKILL.md in this folder."; }
  }
  return { text: "Infinitary crew: not read", detail };
}
