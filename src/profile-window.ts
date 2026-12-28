// An agent started in a terminal with one profile: the plugins, skills and commands its session loads are the profile's,
// whatever is switched on for every other window. No agent settings file is written.
import fs from "node:fs";
import path from "node:path";
import { scanAgents } from "./agents.ts";
import { windowPlugin, type ApplyOptions } from "./apply.ts";
import { writeProfileFile } from "./codex-profile-file.ts";
import { scanCommands } from "./commands.ts";
import { HARNESSES } from "./harness-registry.ts";
import { scanHooks } from "./hooks.ts";
import { scanMcpServers } from "./mcp.ts";
import { scanNativePlugins } from "./native-plugins.ts";
import { realPath, skillRootMeta } from "./paths.ts";
import { loadQuarantine, PackdeckError, presentSkills, profileSkills, recordedName, rootSkills } from "./store.ts";
import { PROFILE_TERMINAL_HARNESS_IDS, type OutsideProfile } from "./terminal-command.ts";
import { formatTomlKey, quoteToml, readTomlTopLevel, tomlTableHeaders } from "./toml-edit.ts";
import { atomicWrite } from "./transaction.ts";
import type { EntityStateStatus, HarnessEntityState, HarnessId, ProfileMember } from "./types.ts";

export type WindowAgent = (typeof PROFILE_TERMINAL_HARNESS_IDS)[number];
export const isWindowAgent = (value: string): value is WindowAgent => (PROFILE_TERMINAL_HARNESS_IDS as readonly string[]).includes(value);

export interface ProfileWindow {
  profile: string;
  agent: WindowAgent;
  // The command without a prompt, and the variables it needs when the agent's folder is not its usual one.
  argv: string[];
  env: Array<[string, string]>;
  // What the session loads all the same.
  outside: OutsideProfile[];
  // Why it cannot open, with nothing written for it.
  blocked: string | null;
  notices: string[];
}

export interface ProfileWindowRequest {
  name: string;
  agent: WindowAgent;
  cwd: string;
  // False only looks; true writes the files the command reads.
  write: boolean;
  platform?: NodeJS.Platform;
}

const display = (agent: HarnessId) => HARNESSES.find((spec) => spec.id === agent)!.display;

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new PackdeckError(`Packdeck could not read ${file}`);
  }
}

function readObject(file: string): Record<string, unknown> {
  const text = readText(file);
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new PackdeckError(`Packdeck could not read ${file}`);
}

const keys = (value: unknown): string[] => (value && typeof value === "object" ? Object.keys(value) : []);

// The folder and each folder above it, nearest first.
function upward(folder: string): string[] {
  const found = [path.resolve(folder)];
  while (path.dirname(found.at(-1)!) !== found.at(-1)) found.push(path.dirname(found.at(-1)!));
  return found;
}

const skillFolders = (folder: string): string[] => {
  try {
    return fs.readdirSync(folder).filter((name) => fs.existsSync(path.join(folder, name, "SKILL.md")));
  } catch {
    return [];
  }
};

const off: EntityStateStatus[] = ["off-packdeck", "off-external", "quarantined"];
const runs = (record: { harnesses?: HarnessId[]; states?: HarnessEntityState[]; sourceKind: string; quarantined?: boolean; stashed?: boolean }, agent: HarnessId) =>
  record.sourceKind !== "library" && !!record.harnesses?.includes(agent) && !record.quarantined && !record.stashed &&
  !off.includes(record.states?.find((state) => state.harness === agent)?.status as EntityStateStatus);

export function profileWindow(home: string, options: ApplyOptions, request: ProfileWindowRequest): ProfileWindow {
  const { agent, cwd, write } = request;
  const platform = request.platform ?? process.platform;
  const plugin = windowPlugin(home, options, request.name, agent, write);
  const { homes } = options;
  const userHome = homes.userHome ?? path.dirname(homes.claude);
  const agentHome = homes[agent];
  const env: Array<[string, string]> = path.resolve(agentHome) === path.resolve(userHome, `.${agent}`) ? [] : [[agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", agentHome]];
  const covered = (kind: string) => plugin.omissions.filter((item) => item.harness === agent && item.kind === kind);

  // The profile's own skills, and the personal copies its plugin leaves to the agent because they are the same skill.
  const present = presentSkills(plugin.profile, plugin.packs);
  const kept = new Set(profileSkills(present.profile, present.packs).map((skill) => realPath(skill.symlinkTarget ?? skill.directory)));
  for (const omission of covered("skill")) {
    const [, rootId, relative] = /^root:([^:]+):skill:(.*)$/.exec(omission.coveredBy) ?? [];
    const root = homes.skillRoots.find((item) => item.id === rootId);
    if (root) kept.add(realPath(path.join(root.path, relative)));
  }
  const quarantine = loadQuarantine(home);
  const personal = homes.skillRoots.filter((root) => !root.system).flatMap((root) =>
    rootSkills(root, quarantine, { knownName: recordedName(home, root) })
      .filter((skill) => skillRootMeta(skill).harnesses.includes(agent) && !skill.relativePath?.startsWith(".system/"))
      .filter((skill) => !quarantine.some((entry) => entry.rootId === root.id && entry.relativePath === skill.relativePath)));
  const isKept = (skill: (typeof personal)[number]) => kept.has(realPath(skill.symlinkTarget ?? skill.directory));
  const switchedOff = personal.filter((skill) => !isKept(skill));

  const members = (kind: ProfileMember["kind"]) => new Set(plugin.profile.members.filter((member) => member.kind === kind).map((member) => member.memberId));
  const outsideParts = <T extends { id: string; name: string }>(records: T[], kind: "hook" | "mcp" | "agent") => {
    const mine = members(kind);
    const names = new Set(covered(kind).map((item) => item.name));
    return records.filter((record) => !mine.has(record.id) && !names.has(record.name)).map((record) => record.name);
  };

  const outside: OutsideProfile[] = [];
  const name = (label: string, names: string[]) => {
    if (names.length > 0) outside.push({ label, names: [...new Set(names)].sort() });
  };
  const skillsDirs = upward(cwd).filter((folder) => folder !== userHome).map((folder) => path.join(folder, agent === "claude" ? ".claude" : ".agents", "skills"));
  name("Skills in this folder", skillsDirs.flatMap(skillFolders));
  name("Hooks", outsideParts(scanHooks(homes, home).filter((record) => runs(record, agent)), "hook"));
  name("MCP servers", outsideParts(scanMcpServers(homes, home).filter((record) => record.enabled !== false && runs(record, agent)), "mcp"));
  name("Subagents", outsideParts(scanAgents(homes, home).filter((record) => runs(record, agent)), "agent"));
  const instructions = agent === "claude" ? ["CLAUDE.md", "CLAUDE.local.md", path.join(".claude", "CLAUDE.md")] : ["AGENTS.md", "AGENTS.override.md"];
  name("Instructions", [
    ...instructions.map((file) => path.join(agentHome, path.basename(file))),
    ...upward(cwd).flatMap((folder) => instructions.map((file) => path.join(folder, file))),
  ].filter((file) => fs.existsSync(file)));
  const folderSettings = agent === "claude"
    ? [path.join(".claude", "settings.json"), path.join(".claude", "settings.local.json"), ".mcp.json"]
    : [path.join(".codex", "config.toml"), path.join(".codex", "hooks.json")];
  name("Folder settings", folderSettings.map((file) => path.join(cwd, file)).filter((file) => path.dirname(file) !== agentHome && fs.existsSync(file)));

  let blocked: string | null = null;
  let argv: string[];
  if (agent === "claude") {
    const settingsFiles = [path.join(agentHome, "settings.json"), path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json")];
    const settings = settingsFiles.map(readObject);
    const marketplace = (settings[0].extraKnownMarketplaces as Record<string, { source?: { path?: unknown } }> | undefined)?.packdeck;
    if (marketplace && (typeof marketplace.source?.path !== "string" || realPath(marketplace.source.path) !== realPath(plugin.marketplace))) {
      blocked = `Claude Code already has another marketplace named packdeck in ${settingsFiles[0]}`;
    }
    const enabled: Record<string, boolean> = {};
    for (const id of [
      ...scanNativePlugins(homes, home).plugins.filter((item) => item.agent === "claude").map((item) => item.pluginId),
      ...settings.flatMap((file) => keys(file.enabledPlugins)),
    ]) enabled[id] = false;
    for (const [id, on] of plugin.enabled) enabled[id] = on;
    // Claude Code switches personal skills and commands by name, so one that shares a name with a kept one stays loaded.
    const keptNames = new Set(personal.filter(isKept).flatMap((skill) => [skill.name, path.basename(skill.relativePath ?? skill.directory)]));
    const commandMembers = members("command");
    const commands = scanCommands(homes, home).filter((record) => runs(record, agent) && !commandMembers.has(record.id)).map((record) => record.slashName.replace(/^\//, ""));
    const offNames = [...switchedOff.flatMap((skill) => [skill.name, path.basename(skill.relativePath ?? skill.directory)]), ...commands];
    name("Skills that share a name with one in the profile", offNames.filter((item) => keptNames.has(item)));
    const text = JSON.stringify({
      extraKnownMarketplaces: { packdeck: { source: { source: "directory", path: plugin.marketplace } } },
      enabledPlugins: enabled,
      skillOverrides: Object.fromEntries([...new Set(offNames)].filter((item) => !keptNames.has(item)).sort().map((item) => [item, "off"])),
    });
    // PowerShell changes the quotes inside an argument it passes to a program, so Windows reads the same text from a file.
    if (platform === "win32") {
      const file = path.join(home, "windows", `${plugin.slug}.json`);
      if (write && !blocked) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        atomicWrite(file, text);
      }
      argv = ["claude", "--settings", file];
    } else argv = ["claude", "--settings", text];
  } else {
    const config = readText(path.join(agentHome, "config.toml"));
    const headers = [...tomlTableHeaders(config)];
    if (readTomlTopLevel(config).profile !== undefined || headers.includes(`[profiles.${plugin.slug}]`)) {
      blocked = `Codex refuses --profile while ${path.join(agentHome, "config.toml")} holds its old profile settings`;
    } else if (!plugin.installed) {
      blocked = `Codex has no current copy of ${request.name}. Turn ${request.name} on once, then open it again.`;
    }
    const ids = headers.flatMap((header) => {
      const [, key] = /^\[plugins\.("(?:[^"\\]|\\.)*"|[A-Za-z0-9_-]+)\]$/.exec(header) ?? [];
      return key === undefined ? [] : [key.startsWith('"') ? (JSON.parse(key) as string) : key];
    });
    const enabled = new Map<string, boolean>([...ids.map((id): [string, boolean] => [id, false]), ...plugin.enabled]);
    name("Commands", scanCommands(homes, home).filter((record) => runs(record, agent)).map((record) => record.slashName));
    const tables = [
      ...[...enabled].sort(([left], [right]) => (left < right ? -1 : 1)).map(([id, on]) => `[plugins.${formatTomlKey(id)}]\nenabled = ${on}\n`),
      ...[...new Set(switchedOff.map((skill) => path.join(skill.directory, "SKILL.md")))].sort().map((file) => `[[skills.config]]\npath = ${quoteToml(file)}\nenabled = false\n`),
    ];
    const text = [`# Written by Packdeck for the profile ${request.name.replace(/\p{Cc}/gu, " ")}. Restore removes it.`, "", tables.join("\n")].join("\n");
    const file = path.join(agentHome, `${plugin.slug}.config.toml`);
    if (!blocked && !fs.existsSync(agentHome)) blocked = `Packdeck found no Codex folder at ${agentHome}`;
    blocked ??= writeProfileFile(home, file, request.name, text, write);
    argv = ["codex", "--profile", plugin.slug];
  }
  outside.push({ label: `${display(agent)}'s own`, names: agent === "claude" ? ["built-in skills", "claude.ai connectors", "anything your organization manages"] : ["built-in skills", "anything your organization manages"] });
  return { profile: request.name, agent, argv, env, outside, blocked, notices: plugin.notices };
}
