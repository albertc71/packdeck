import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CREW_ROOTS, CREW_UNKNOWN, type CrewSource, type CrewState, type CrewCopy, type CrewBadge, type CrewConfig } from "./crew-reader-contract.ts";

const CHANNEL = "inf:settings:personal-resources:get";
const EXCLUDED = "infinitary-axi";
const otherParts = new Set([".claude-plugin", "commands", "agents", "hooks", ".mcp.json", ".lsp.json", "output-styles", "workflows", "themes", "monitors", "bin", "settings.json", ".git", "node_modules"]);
const manifestFile = ".claude-plugin/plugin.json";

function names(dir: string): string[] {
  try { return fs.readdirSync(dir).sort(); } catch { return []; }
}
function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}
function inside(root: string, file: string): boolean {
  try {
    const relative = path.relative(fs.realpathSync(root), fs.realpathSync(file));
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch { return false; }
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function json(file: string): Record<string, unknown> {
  try { return record(JSON.parse(fs.readFileSync(file, "utf8"))); } catch { return {}; }
}
function localNames(root: string, fileExists: (file: string) => boolean) {
  return names(root).filter((name) => !name.startsWith(".")).flatMap((name) => {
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

function pluginAt(id: string, root: string, on: Record<string, unknown>, saved: boolean, fileExists: (file: string) => boolean): CrewCopy[] {
  if (!safeName(id)) return [];
  const file = path.join(root, manifestFile);
  const manifest = inside(root, file) ? json(file) : {};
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
    if (!inside(root, dir)) continue;
    const skills = fileExists(path.join(dir, "SKILL.md")) ? [{ name: path.basename(dir), dir }] : localNames(dir, fileExists);
    for (const skill of skills) {
      if (!found.has(skill.name) && inside(root, skill.dir) && inside(root, path.join(skill.dir, "SKILL.md"))) found.set(skill.name, skill.dir);
    }
  }
  if (!found.size && fileExists(path.join(root, "SKILL.md")) && inside(root, path.join(root, "SKILL.md"))) found.set(name, root);
  return [...found].map(([skill, dir]) => ({ name: skill, dir, folder: dir === root ? root : path.dirname(dir), plugin: { id, name } }));
}

// Parity with Infinitary 0.8.18's personalResources, skillFolders and turnedOnClaudePlugins.
// The cap and duplicate choice happen before the file is read, so a rejected file does not free its slot or expose a second personal copy.
export function readCrewSkills(home: string): Map<string, CrewCopy> {
  return crewScanner(home)();
}

// One refresh can ask what a shared-folder move would do for several cards. Reuse file checks only within that refresh.
export function crewScanner(home: string) {
  const files = new Map<string, boolean>();
  const reads = new Map<string, boolean>();
  const cached = (cache: Map<string, boolean>, file: string, check: (file: string) => boolean) => {
    let value = cache.get(file);
    if (value === undefined) { value = check(file); cache.set(file, value); }
    return value;
  };
  return (without: ReadonlySet<string> = new Set()) => selectSkills(home, without,
    (file) => cached(files, file, isFile), (file) => cached(reads, file, readable));
}

function selectSkills(home: string, without: ReadonlySet<string>, fileExists: (file: string) => boolean, canRead: (file: string) => boolean): Map<string, CrewCopy> {
  const claude = path.join(home, ".claude");
  const roots = [path.join(home, ".agents", "skills"), path.join(claude, "skills")];
  const removed = (at: string) => [...without].some((dir) => {
    const file = path.resolve(at);
    return file === dir || file.startsWith(dir + path.sep);
  });
  const exists = (file: string) => !removed(file) && fileExists(file);
  const personal = new Map<string, CrewCopy>();
  for (const [index, root] of roots.entries()) for (const skill of localNames(root, exists)) {
    if (skill.name !== EXCLUDED && !personal.has(skill.name)) personal.set(skill.name, { ...skill, folder: CREW_ROOTS[index] });
  }
  const read = (skill: CrewCopy) => canRead(path.join(skill.dir, "SKILL.md"));
  const selected = new Map([...personal].slice(0, 256).filter(([, skill]) => read(skill)));
  const enabled = record(json(path.join(claude, "settings.json")).enabledPlugins);
  const catalog = json(path.join(claude, "plugins", "installed_plugins.json"));
  const plugins: Array<{ id: string; root: string; saved: boolean }> = [];
  if (catalog.version === 2) for (const [id, entries] of Object.entries(record(catalog.plugins))) {
    const user = Array.isArray(entries) && entries.map(record).find((entry) => entry.scope === "user" && typeof entry.installPath === "string");
    if (user && !removed(user.installPath as string)) plugins.push({ id, root: user.installPath as string, saved: false });
  }
  for (const folder of names(roots[1])) {
    const root = path.join(roots[1], folder);
    const file = path.join(root, manifestFile);
    if (folder.startsWith(".") || removed(root) || exists(path.join(root, "SKILL.md")) || !fileExists(file) || !inside(root, file)) continue;
    const name = json(file).name;
    plugins.push({ id: `${typeof name === "string" ? name : folder}@skills-dir`, root, saved: true });
  }
  plugins.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  for (const { id, root, saved } of plugins) for (const skill of pluginAt(id, root, enabled, saved, exists)) {
    if (skill.name !== EXCLUDED && !selected.has(skill.name) && read(skill)) selected.set(skill.name, skill);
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
