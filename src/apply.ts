import fs from "node:fs";
import path from "node:path";
import { editJsonStringArray, setJsonKey } from "./json-edit.ts";
import { insideRoot, pluginSlug } from "./paths.ts";
import { PackdeckError, loadPacks, loadProfiles, loadState, loadSwitches, profileSkills, saveState } from "./store.ts";
import { editTomlStringArray, upsertSkillsConfig, upsertTable } from "./toml-edit.ts";
import type { AgentId, ApplyReport, Clash, CommandResult, CommandRunner, Homes, PackRecord, Profile, StateFile } from "./types.ts";

const EFFECTS = [
  "Claude Code: run /reload-plugins",
  "Codex: start a new session",
  "Antigravity: start a new conversation",
  "Grok Build: reload plugins in the session",
];

export interface ApplyOptions {
  homes: Homes;
  allowRoots: string[];
  beforeWrite?: (file: string) => void;
  registerWithCli?: boolean;
  runner?: CommandRunner;
}

export function clashes(home: string): Clash[] {
  const packs = loadPacks(home);
  const names = new Map<string, string[]>();
  for (const profile of loadProfiles(home).filter((item) => item.on)) {
    for (const skill of profileSkills(profile, packs)) {
      const holders = names.get(skill.name) ?? [];
      if (!holders.includes(profile.name)) holders.push(profile.name);
      names.set(skill.name, holders);
    }
  }
  return [...names.entries()]
    .filter(([, holders]) => holders.length > 1)
    .map(([name, profiles]) => ({ name, profiles }));
}

export function apply(home: string, options: ApplyOptions): ApplyReport {
  const profiles = loadProfiles(home);
  const packs = loadPacks(home);
  const state = loadState(home);
  const marketplace = writeMarketplace(home, profiles, packs);
  state.takeovers = discoverTakeovers(options.homes, packs);
  for (const profile of profiles) writeProfilePlugin(home, profile, packs);
  writeAgentSettings(home, options, state, profiles, packs, marketplace, state.takeovers);
  saveState(home, state);
  const commands = options.registerWithCli && options.runner ? registerWithAgents(options.runner, marketplace, profiles) : [];
  return { clashes: clashes(home), effects: EFFECTS, commands };
}

export function restore(home: string, options: ApplyOptions): void {
  const state = loadState(home);
  for (const journal of Object.values(state.files)) {
    if (!fs.existsSync(journal.path)) continue;
    let next = fs.readFileSync(journal.path, "utf8");
    for (const entry of [...journal.entries].reverse()) {
      next = undoEntry(next, entry.pointer, entry.before);
    }
    commitWrite(journal.path, next, options);
    if (journal.created && next.trim() === "{}") fs.rmSync(journal.path, { force: true });
  }
  state.files = {};
  saveState(home, state);
}

function writeMarketplace(home: string, profiles: Profile[], packs: PackRecord[]): string {
  const directory = path.join(home, "generated", "marketplace");
  fs.mkdirSync(path.join(directory, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(directory, ".agents", "plugins"), { recursive: true });
  const plugins = profiles.map((profile) => ({
    name: pluginSlug(profile.name),
    description: describe(profile, packs),
  }));
  fs.writeFileSync(
    path.join(directory, ".claude-plugin", "marketplace.json"),
    JSON.stringify(
      {
        name: "packdeck",
        owner: { name: "Packdeck" },
        plugins: plugins.map((item) => ({ name: item.name, source: `./plugins/${item.name}`, description: item.description })),
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(
    path.join(directory, ".agents", "plugins", "marketplace.json"),
    JSON.stringify(
      {
        name: "packdeck",
        interface: { displayName: "Packdeck" },
        plugins: plugins.map((item) => ({
          name: item.name,
          source: { source: "local", path: `./plugins/${item.name}` },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL", products: ["CODEX"] },
          category: "Developer Tools",
        })),
      },
      null,
      2,
    ) + "\n",
  );
  return directory;
}

function writeProfilePlugin(home: string, profile: Profile, packs: PackRecord[]): void {
  const name = pluginSlug(profile.name);
  const directory = path.join(home, "generated", "marketplace", "plugins", name);
  fs.rmSync(directory, { recursive: true, force: true });
  fs.mkdirSync(path.join(directory, "skills"), { recursive: true });
  const manifest = { name, version: "0.0.0", description: describe(profile, packs), skills: "./skills/" };
  fs.mkdirSync(path.join(directory, ".claude-plugin"), { recursive: true });
  fs.mkdirSync(path.join(directory, ".codex-plugin"), { recursive: true });
  const text = JSON.stringify(manifest, null, 2) + "\n";
  fs.writeFileSync(path.join(directory, ".claude-plugin", "plugin.json"), text);
  fs.writeFileSync(path.join(directory, ".codex-plugin", "plugin.json"), text);
  fs.writeFileSync(path.join(directory, "plugin.json"), text);
  // A copy in the shared skills folder would turn the skill on in Codex, Grok and Antigravity together.
  for (const skill of profileSkills(profile, packs)) {
    fs.symlinkSync(skill.directory, path.join(directory, "skills", skill.name), "junction");
  }
}

function writeAgentSettings(
  home: string,
  options: ApplyOptions,
  state: StateFile,
  profiles: Profile[],
  packs: PackRecord[],
  marketplace: string,
  takeovers: StateFile["takeovers"],
): void {
  const claudeSettings = path.join(options.homes.claude, "settings.json");
  const installed = path.join(options.homes.claude, "plugins", "installed_plugins.json");
  const known = path.join(options.homes.claude, "plugins", "known_marketplaces.json");
  const codex = path.join(options.homes.codex, "config.toml");
  const gemini = path.join(options.homes.gemini, "config.json");
  const geminiSkills = path.join(options.homes.gemini, "skills.json");
  const grok = path.join(options.homes.grok, "config.toml");
  const switches = loadSwitches(home);

  editOwned(home, state, claudeSettings, options, (text) => {
    let next = text;
    next = rememberJsonKey(state, claudeSettings, next, ["extraKnownMarketplaces"], "packdeck", {
      source: { source: "local", path: marketplace },
    });
    for (const [id, enabled] of desiredPlugins("claude", profiles, packs, takeovers)) {
      next = rememberJsonKey(state, claudeSettings, next, ["enabledPlugins"], id, enabled);
    }
    for (const skill of switches) {
      next = rememberJsonKey(
        state,
        claudeSettings,
        next,
        ["skillOverrides"],
        skill.name,
        skill.enabled ? undefined : "off",
      );
    }
    return next;
  });

  editOwned(home, state, installed, options, (text) => {
    let next = text.trim() === "" ? '{ "version": 2, "plugins": {} }\n' : text;
    if (text.trim() === "") markCreated(state, installed);
    for (const profile of profiles) {
      const id = `${pluginSlug(profile.name)}@packdeck`;
      next = rememberJsonKey(state, installed, next, ["plugins"], id, {
        scope: "user",
        installPath: path.join(marketplace, "plugins", pluginSlug(profile.name)),
        version: "0.0.0",
      });
    }
    return next;
  });

  editOwned(home, state, known, options, (text) => {
    let next = text.trim() === "" ? "{}\n" : text;
    if (text.trim() === "") markCreated(state, known);
    return rememberJsonKey(state, known, next, [], "packdeck", {
      source: { source: "local", path: marketplace },
      installLocation: marketplace,
    });
  });

  editOwned(home, state, codex, options, (text) => {
    let next = rememberTomlTable(state, codex, text, "[marketplaces.packdeck]", {
      source_type: '"local"',
      source: `'${marketplace.replaceAll("'", "")}'`,
    });
    for (const [id, enabled] of desiredPlugins("codex", profiles, packs, takeovers)) {
      next = rememberTomlTable(state, codex, next, `[plugins."${id}"]`, { enabled: enabled ? "true" : "false" });
    }
    for (const skill of switches) {
      const record = packs.flatMap((pack) => pack.skills).find((item) => item.name === skill.name && item.packId === skill.packId);
      if (!record) continue;
      next = rememberSkillsConfig(state, codex, next, path.join(record.directory, "SKILL.md"), skill.enabled);
    }
    return next;
  });

  editOwned(home, state, gemini, options, (text) => {
    let next = text.trim() === "" ? "{}\n" : text;
    for (const [id, enabled] of desiredPlugins("antigravity", profiles, packs, takeovers)) {
      next = rememberJsonKey(state, gemini, next, ["plugins"], id.split("@")[0], { enabled });
    }
    return next;
  });

  editOwned(home, state, geminiSkills, options, (text) => {
    const off = switches.filter((item) => !item.enabled).map((item) => item.name);
    const on = switches.filter((item) => item.enabled).map((item) => item.name);
    if (off.length === 0 && on.length === 0) return text;
    let next = text.trim() === "" ? "{}\n" : text;
    if (text.trim() === "") markCreated(state, geminiSkills);
    return rememberJsonArray(state, geminiSkills, next, [], "exclude", off, on);
  });

  editOwned(home, state, grok, options, (text) => {
    const pluginsDir = path.join(home, "generated", "marketplace", "plugins");
    let next = rememberTomlArray(state, grok, text, "plugins", "paths", [pluginsDir], []);
    for (const [id, enabled] of desiredPlugins("grok", profiles, packs, takeovers)) {
      const name = id.split("@")[0];
      if (enabled) {
        next = rememberTomlArray(state, grok, next, "plugins", "enabled", [name], []);
        next = rememberTomlArray(state, grok, next, "plugins", "disabled", [], [name]);
      } else {
        next = rememberTomlArray(state, grok, next, "plugins", "disabled", [name], []);
        next = rememberTomlArray(state, grok, next, "plugins", "enabled", [], [name]);
      }
    }
    const off = switches.filter((item) => !item.enabled).map((item) => item.name);
    const on = switches.filter((item) => item.enabled).map((item) => item.name);
    if (off.length || on.length) next = rememberTomlArray(state, grok, next, "skills", "disabled", off, on);
    return next;
  });
}

function desiredPlugins(
  agent: AgentId,
  profiles: Profile[],
  packs: PackRecord[],
  takeovers: StateFile["takeovers"],
): Map<string, boolean> {
  const desired = new Map<string, boolean>();
  const qualified = (slug: string) => (agent === "antigravity" || agent === "grok" ? slug : `${slug}@packdeck`);
  for (const profile of profiles) {
    const generated = qualified(pluginSlug(profile.name));
    const whole = profile.members.length === 1 && profile.members[0].skillName === undefined;
    const takeover = whole
      ? takeovers.find((item) => item.agent === agent && item.packId === profile.members[0].packId)
      : undefined;
    if (profile.on && takeover) {
      desired.set(takeover.pluginId, true);
      desired.set(generated, false);
    } else {
      desired.set(generated, profile.on);
    }
    if (!profile.on) continue;
    // A matching marketplace plugin stays off unless a profile holds that whole pack and is on.
    // Otherwise skills the profile did not pick would stay visible beside the generated plugin.
    for (const packId of new Set(profileSkills(profile, packs).map((skill) => skill.packId))) {
      const taken = takeovers.find((item) => item.agent === agent && item.packId === packId);
      if (taken && desired.get(taken.pluginId) !== true) desired.set(taken.pluginId, false);
    }
  }
  for (const profile of profiles.filter((item) => item.on && item.members.length === 1 && item.members[0].skillName === undefined)) {
    const taken = takeovers.find((item) => item.agent === agent && item.packId === profile.members[0].packId);
    if (taken) desired.set(taken.pluginId, true);
  }
  return desired;
}

export function discoverTakeovers(homes: Homes, packs: PackRecord[]): StateFile["takeovers"] {
  const found: StateFile["takeovers"] = [];
  const add = (agent: AgentId, pluginId: string) => {
    const pack = packs.find((item) => !item.id.startsWith("installed:") && pluginMatches(item, pluginId));
    if (!pack || found.some((item) => item.agent === agent && item.pluginId === pluginId)) return;
    found.push({ agent, pluginId, packId: pack.id });
  };
  const settings = readIf(path.join(homes.claude, "settings.json"));
  if (settings.trim()) {
    const parsed = JSON.parse(settings) as { enabledPlugins?: Record<string, boolean> };
    for (const id of Object.keys(parsed.enabledPlugins ?? {})) add("claude", id);
  }
  const installed = readIf(path.join(homes.claude, "plugins", "installed_plugins.json"));
  if (installed.trim()) {
    const parsed = JSON.parse(installed) as { plugins?: Record<string, unknown> };
    for (const id of Object.keys(parsed.plugins ?? {})) add("claude", id);
  }
  for (const match of readIf(path.join(homes.codex, "config.toml")).matchAll(/^\[plugins\."([^"]+)"\]/gm)) add("codex", match[1]);
  const gemini = readIf(path.join(homes.gemini, "config.json"));
  if (gemini.trim()) {
    const parsed = JSON.parse(gemini) as { plugins?: Record<string, unknown> };
    for (const id of Object.keys(parsed.plugins ?? {})) add("antigravity", id);
  }
  return found;
}

function pluginMatches(pack: PackRecord, pluginId: string): boolean {
  const name = pluginId.split("@")[0];
  return pack.installedPluginNames.includes(name) || pack.id === name || pack.id.endsWith(`/${name}`);
}

function editOwned(
  home: string,
  state: StateFile,
  file: string,
  options: ApplyOptions,
  mutate: (text: string) => string,
): void {
  if (!insideRoot(file, options.allowRoots)) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const existed = fs.existsSync(file);
  const first = existed ? fs.readFileSync(file, "utf8") : "";
  const next = mutate(first);
  options.beforeWrite?.(file);
  const second = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  if (second !== first) {
    throw new PackdeckError(`settings changed while Packdeck was reading ${path.basename(file)}; nothing written`);
  }
  if (existed) backupFirst(home, state, file, first, options);
  commitWrite(file, next, options);
  saveState(home, state);
}

function backupFirst(home: string, state: StateFile, file: string, original: string, options: ApplyOptions): void {
  const journal = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  if (!journal.backup) {
    const backup = path.join(home, "backups", `${path.basename(file)}.${Buffer.from(file).toString("hex").slice(0, 8)}`);
    if (!insideRoot(backup, options.allowRoots)) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${backup}`);
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, original);
    journal.backup = backup;
  }
  state.files[file] = journal;
}

function commitWrite(file: string, text: string, options: ApplyOptions): void {
  if (!insideRoot(file, options.allowRoots)) throw new PackdeckError(`refusing to write outside Packdeck's homes: ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) fs.writeFileSync(file, text);
}

function markCreated(state: StateFile, file: string): void {
  const journal = state.files[file] ?? { path: file, backup: null, created: true, entries: [] };
  journal.created = true;
  state.files[file] = journal;
}

function journal(state: StateFile, file: string): StateFile["files"][string] {
  const current = state.files[file] ?? { path: file, backup: null, created: false, entries: [] };
  state.files[file] = current;
  return current;
}

function remember(state: StateFile, file: string, pointer: string, before: string): void {
  const book = journal(state, file);
  if (!book.entries.some((entry) => entry.pointer === pointer)) book.entries.push({ pointer, before });
}

function rememberJsonKey(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  value: unknown,
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  remember(state, file, `json:${[...keyPath, key].join("/")}`, jsonBefore(next, keyPath, key));
  return setJsonKey(next, keyPath, key, value);
}

function rememberJsonArray(
  state: StateFile,
  file: string,
  text: string,
  keyPath: string[],
  key: string,
  add: string[],
  remove: string[],
): string {
  let next = text.trim() === "" ? "{}\n" : text;
  const built: string[] = [];
  for (const segment of keyPath) {
    if (jsonBefore(next, built, segment) === "absent") {
      remember(state, file, `json:${[...built, segment].join("/")}`, "absent");
      next = setJsonKey(next, built, segment, {});
    }
    built.push(segment);
  }
  if (jsonBefore(next, keyPath, key) === "absent") {
    remember(state, file, `json:${[...keyPath, key].join("/")}`, "absent");
    next = setJsonKey(next, keyPath, key, []);
  }
  const current = jsonArray(next, keyPath, key);
  for (const item of [...add, ...remove]) {
    remember(state, file, `jarray:${[...keyPath, key].join("/")}/${item}`, current.includes(item) ? "present" : "absent");
  }
  return editJsonStringArray(next, keyPath, key, add, remove);
}

function rememberTomlTable(
  state: StateFile,
  file: string,
  text: string,
  header: string,
  assignments: Record<string, string>,
): string {
  remember(state, file, `toml:${header}`, text.includes(header) ? enabledValue(text, header) : "absent");
  return upsertTable(text, header, assignments);
}

function rememberTomlArray(
  state: StateFile,
  file: string,
  text: string,
  section: string,
  key: string,
  add: string[],
  remove: string[],
): string {
  if (!new RegExp(`^\\[${section}\\]\\s*$`, "m").test(text)) {
    remember(state, file, `toml-section:[${section}]`, "absent");
  }
  for (const item of [...add, ...remove]) {
    remember(state, file, `tarray:${section}.${key}/${item}`, tomlArrayHas(text, section, key, item) ? "present" : "absent");
  }
  return editTomlStringArray(text, section, key, add, remove);
}

function rememberSkillsConfig(state: StateFile, file: string, text: string, skillPath: string, enabled: boolean): string {
  remember(state, file, `skill:${skillPath}`, skillsBefore(text, skillPath));
  return upsertSkillsConfig(text, skillPath, enabled);
}

function undoEntry(text: string, pointer: string, before: string): string {
  if (pointer.startsWith("toml-section:")) {
    if (before === "absent") return upsertTable(text, pointer.slice("toml-section:".length), null);
    return text;
  }
  if (pointer.startsWith("toml:")) {
    const header = pointer.slice("toml:".length);
    if (before === "absent") return upsertTable(text, header, null);
    return upsertTable(text, header, { enabled: before });
  }
  if (pointer.startsWith("skill:")) {
    const skillPath = pointer.slice("skill:".length);
    if (before === "absent") return upsertSkillsConfig(text, skillPath, null);
    return upsertSkillsConfig(text, skillPath, before === "true");
  }
  if (pointer.startsWith("tarray:")) {
    const body = pointer.slice("tarray:".length);
    const slash = body.lastIndexOf("/");
    const [section, key] = body.slice(0, slash).split(".");
    const item = body.slice(slash + 1);
    if (before === "absent") return editTomlStringArray(text, section, key, [], [item]);
    return editTomlStringArray(text, section, key, [item], []);
  }
  if (pointer.startsWith("jarray:")) {
    const body = pointer.slice("jarray:".length);
    const slash = body.lastIndexOf("/");
    const parts = body.slice(0, slash).split("/");
    const item = body.slice(slash + 1);
    const key = parts.pop() as string;
    if (before === "absent") return editJsonStringArray(text, parts, key, [], [item]);
    return editJsonStringArray(text, parts, key, [item], []);
  }
  if (pointer.startsWith("json:")) {
    const parts = pointer.slice("json:".length).split("/").filter(Boolean);
    const key = parts.pop() as string;
    if (before === "absent") return setJsonKey(text, parts, key, undefined);
    return setJsonKey(text, parts, key, JSON.parse(before) as unknown);
  }
  return text;
}

function jsonBefore(text: string, keyPath: string[], key: string): string {
  if (text.trim() === "") return "absent";
  try {
    let cursor: unknown = JSON.parse(text);
    for (const segment of keyPath) {
      if (!cursor || typeof cursor !== "object" || !(segment in (cursor as object))) return "absent";
      cursor = (cursor as Record<string, unknown>)[segment];
    }
    if (!cursor || typeof cursor !== "object" || !(key in (cursor as object))) return "absent";
    return JSON.stringify((cursor as Record<string, unknown>)[key]);
  } catch {
    return "absent";
  }
}

function jsonArray(text: string, keyPath: string[], key: string): string[] {
  const raw = jsonBefore(text, keyPath, key);
  if (raw === "absent") return [];
  const value = JSON.parse(raw) as unknown;
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function enabledValue(text: string, header: string): string {
  const start = text.indexOf(header);
  const next = text.slice(start + header.length).search(/\n\[/);
  const body = text.slice(start, next < 0 ? undefined : start + header.length + next);
  const match = body.match(/enabled\s*=\s*(true|false)/);
  return match ? match[1] : "absent";
}

function skillsBefore(text: string, skillPath: string): string {
  const needle = skillPath.replaceAll("\\", "/").toLowerCase();
  for (const block of text.split("[[skills.config]]").slice(1)) {
    const pathLine = block.match(/path\s*=\s*(.+)/);
    if (!pathLine) continue;
    const value = pathLine[1].trim().replace(/^['"]|['"]$/g, "").replaceAll("\\", "/").toLowerCase();
    if (value !== needle) continue;
    const enabled = block.match(/enabled\s*=\s*(true|false)/);
    return enabled ? enabled[1] : "true";
  }
  return "absent";
}

function tomlArrayHas(text: string, section: string, key: string, item: string): boolean {
  const header = `[${section}]`;
  const start = text.indexOf(`${header}\n`);
  if (start < 0) return false;
  const rest = text.slice(start + header.length);
  const end = rest.search(/\n\[/);
  const body = rest.slice(0, end < 0 ? undefined : end);
  const assignment = body.match(new RegExp(`${key}\\s*=\\s*(\\[[\\s\\S]*?\\])`));
  return assignment ? assignment[1].includes(JSON.stringify(item)) : false;
}

function registerWithAgents(
  runner: CommandRunner,
  marketplace: string,
  profiles: Profile[],
): Array<CommandResult & { command: string }> {
  const calls: Array<[string, string[]]> = [["claude", ["plugin", "marketplace", "add", marketplace, "--scope", "user"]]];
  for (const profile of profiles) {
    const name = pluginSlug(profile.name);
    const directory = path.join(marketplace, "plugins", name);
    const verb = profile.on ? "enable" : "disable";
    calls.push(
      ["claude", ["plugin", "install", name, "--marketplace", marketplace, "--scope", "user", "-y"]],
      ["claude", ["plugin", verb, `${name}@packdeck`]],
      ["agy", ["plugin", "install", directory]],
      ["agy", ["plugin", verb, name]],
      ["grok", ["plugin", "install", directory, "--trust"]],
      ["grok", ["plugin", verb, name]],
    );
  }
  return calls.map(([command, args]) => ({ command: [command, ...args].join(" "), ...runner.run(command, args) }));
}

function describe(profile: Profile, packs: PackRecord[]): string {
  return `Packdeck profile ${profile.name}: ${profileSkills(profile, packs).map((skill) => skill.name).join(", ")}`;
}

function readIf(file: string): string {
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}
