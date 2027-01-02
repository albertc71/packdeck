// An agent started in a terminal with one profile: the plugins, skills and commands its session loads are the profile's,
// whatever is switched on for every other window. No agent settings file is written.
import fs from "node:fs";
import path from "node:path";
import { scanAgents } from "./agents.ts";
import { windowPlugin, type ApplyOptions } from "./apply.ts";
import { writeProfileFile } from "./codex-profile-file.ts";
import { scanCommands } from "./commands.ts";
import { claudeRuns } from "./dedupe.ts";
import { HARNESSES } from "./harness-registry.ts";
import { isRefusedCodexHook, scanHooks } from "./hooks.ts";
import { scanMcpServers } from "./mcp.ts";
import { scanNativePlugins } from "./native-plugins.ts";
import { readBoundedFile, realPath, skillRootMeta } from "./paths.ts";
import { isWholePackMember, loadQuarantine, PackdeckError, presentSkills, profileSkills, recordedName, rootSkills, type CliErrorCode } from "./store.ts";
import { PROFILE_TERMINAL_HARNESS_IDS, type OutsideProfile } from "./terminal-command.ts";
import { codexPluginIds, formatTomlKey, quoteToml, readTomlTopLevel, tomlPaths } from "./toml-edit.ts";
import { atomicWrite } from "./transaction.ts";
import type { EntityStateStatus, HarnessEntityState, HarnessId, ProfileMember } from "./types.ts";

export type WindowAgent = (typeof PROFILE_TERMINAL_HARNESS_IDS)[number];
export const isWindowAgent = (value: string): value is WindowAgent => (PROFILE_TERMINAL_HARNESS_IDS as readonly string[]).includes(value);

const blockedCodes = new WeakMap<object, CliErrorCode>();

export function markBlockedCode<T extends object>(target: T, code: CliErrorCode): T {
  blockedCodes.set(target, code);
  return target;
}

export function blockedCodeOf(target: object | null | undefined): CliErrorCode | undefined {
  return target ? blockedCodes.get(target) : undefined;
}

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
    // A workspace folder is not the person's own, so a pipe there must not hold the read.
    return readBoundedFile(file, 16 * 1024 * 1024).toString("utf8");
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

const holdsMarkdown = (folder: string): boolean => {
  try {
    return fs.readdirSync(folder, { recursive: true, encoding: "utf8" }).some((name) => name.endsWith(".md"));
  } catch {
    return false;
  }
};

const off: EntityStateStatus[] = ["off-packdeck", "off-external", "quarantined"];
const runs = (record: { harnesses?: HarnessId[]; states?: HarnessEntityState[]; sourceKind: string; quarantined?: boolean; stashed?: boolean }, agent: HarnessId) =>
  record.sourceKind !== "library" && !!record.harnesses?.includes(agent) && !record.quarantined && !record.stashed &&
  !off.includes(record.states?.find((state) => state.harness === agent)?.status as EntityStateStatus);

export function profileWindow(home: string, options: ApplyOptions, request: ProfileWindowRequest): ProfileWindow {
  const { agent, cwd, write } = request;
  const platform = request.platform ?? process.platform;
  // Looks first: nothing is written until the window is known to open.
  let plugin = windowPlugin(home, options, request.name, agent, false);
  const { homes } = options;
  const userHome = path.resolve(homes.userHome ?? path.dirname(homes.claude));
  const agentHome = path.resolve(homes[agent]);
  const env: Array<[string, string]> = agentHome === path.join(userHome, `.${agent}`) ? [] : [[agent === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", agentHome]];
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

  // Whether the profile holds this record. A whole installed folder is its skills only, so it holds no other part.
  const held = (kind: ProfileMember["kind"], record: { id: string; name: string; packId: string }) => plugin.profile.members.some((member) => {
    if (member.kind === kind && member.memberId === record.id) return true;
    if (member.packId !== record.packId) return false;
    if (isWholePackMember(member)) return !record.packId.startsWith("installed:");
    return member.kind === kind && (member.memberId ? member.memberId === record.name : member.memberName?.toLowerCase() === record.name.toLowerCase());
  });
  const outsideParts = <T extends { id: string; name: string; packId: string }>(records: T[], kind: "hook" | "mcp" | "agent") => {
    const names = new Set(covered(kind).map((item) => item.name));
    return records.filter((record) => !held(kind, record) && !names.has(record.name)).map((record) => record.name);
  };
  const commands = scanCommands(homes, home).filter((record) => runs(record, agent));
  const slash = (record: (typeof commands)[number]) => record.slashName.replace(/^\//, "");

  const outside: OutsideProfile[] = [];
  const name = (label: string, names: string[]) => {
    if (names.length > 0) outside.push({ label, names: [...new Set(names)].sort() });
  };
  const skillsDirs = upward(cwd).filter((folder) => folder !== userHome).map((folder) => path.join(folder, agent === "claude" ? ".claude" : ".agents", "skills"));
  name("Skills in this folder", skillsDirs.flatMap(skillFolders));
  name("Hooks", outsideParts(scanHooks(homes, home).filter((record) =>
    runs(record, agent)
    && (agent === "claude"
      ? record.storage !== "inline-json" || claudeRuns(record.rawEvent ?? record.event)
      : !isRefusedCodexHook(record)),
  ), "hook"));
  name("MCP servers", outsideParts(scanMcpServers(homes, home).filter((record) => record.enabled !== false && runs(record, agent)), "mcp"));
  name("Subagents", outsideParts(scanAgents(homes, home).filter((record) => runs(record, agent)), "agent"));
  const instructions = agent === "claude" ? ["CLAUDE.md", "CLAUDE.local.md", path.join(".claude", "CLAUDE.md")] : ["AGENTS.md", "AGENTS.override.md"];
  const above = (files: string[]) => upward(cwd).flatMap((folder) => files.map((file) => path.join(folder, file)))
    .filter((file) => path.dirname(file) !== agentHome && fs.existsSync(file));
  let inFolders = above(instructions);
  // Claude Code reads a folder's AGENTS.md only where no CLAUDE.md file applies to it.
  if (agent === "claude" && inFolders.length === 0) inFolders = above(["AGENTS.md", path.join(".claude", "AGENTS.md")]);
  const rules = agent === "claude" ? [path.join(agentHome, "rules"), ...above([path.join(".claude", "rules")])].filter(holdsMarkdown) : [];
  name("Instructions", [...instructions.map((file) => path.join(agentHome, path.basename(file))).filter((file) => fs.existsSync(file)), ...inFolders, ...rules]);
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
    const keptNames = new Set([
      ...personal.filter(isKept).flatMap((skill) => [skill.name, path.basename(skill.relativePath ?? skill.directory)]),
      ...commands.filter((record) => held("command", record)).map(slash),
    ]);
    const offNames = [...switchedOff.flatMap((skill) => [skill.name, path.basename(skill.relativePath ?? skill.directory)]), ...commands.filter((record) => !held("command", record)).map(slash)];
    name("Skills that share a name with one in the profile", offNames.filter((item) => keptNames.has(item)));
    const text = JSON.stringify({
      extraKnownMarketplaces: { packdeck: { source: { source: "directory", path: plugin.marketplace } } },
      enabledPlugins: enabled,
      skillOverrides: Object.fromEntries([...new Set(offNames)].filter((item) => !keptNames.has(item)).sort().map((item) => [item, "off"])),
    });
    if (write && !blocked) plugin = windowPlugin(home, options, request.name, agent, true);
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
    if (readTomlTopLevel(config).profile !== undefined || [...tomlPaths(config)].some(({ path: [top, second] }) => top === "profiles" && second === plugin.slug)) {
      blocked = `Codex refuses --profile while ${path.join(agentHome, "config.toml")} holds its old profile settings`;
    } else if (!plugin.installed) {
      blocked = `Codex has no current copy of ${request.name}. Turn ${request.name} on once, then open it again.`;
    }
    // Codex reads a trusted folder's own settings over the profile file, so its plugins are also set on the command line.
    const projectIds = upward(cwd).map((folder) => path.join(folder, ".codex", "config.toml"))
      .filter((file) => path.dirname(file) !== agentHome).flatMap((file) => codexPluginIds(readText(file)));
    const ids = [...codexPluginIds(config), ...projectIds, ...scanNativePlugins(homes, home).plugins.filter((item) => item.agent === "codex").map((item) => item.pluginId)];
    const enabled = new Map<string, boolean>([...ids.map((id): [string, boolean] => [id, false]), ...plugin.enabled]);
    name("Commands", commands.filter((record) => !held("command", record)).map((record) => record.slashName));
    const tables = [
      ...[...enabled].sort(([left], [right]) => (left < right ? -1 : 1)).map(([id, on]) => `[plugins.${formatTomlKey(id)}]\nenabled = ${on}\n`),
      ...[...new Set(switchedOff.map((skill) => path.join(skill.directory, "SKILL.md")))].sort().map((file) => `[[skills.config]]\npath = ${quoteToml(file)}\nenabled = false\n`),
    ];
    const text = [`# Written by Packdeck for the profile ${request.name.replace(/\p{Cc}/gu, " ")}. Restore removes it.`, "", tables.join("\n")].join("\n");
    const file = path.join(agentHome, `${plugin.slug}.config.toml`);
    if (!blocked && !fs.existsSync(agentHome)) blocked = `Packdeck found no Codex folder at ${agentHome}`;
    blocked ??= writeProfileFile(home, options.allowRoots, file, request.name, text, write);
    // Literal quotes, since PowerShell changes double quotes inside an argument.
    const override = [...new Set(projectIds)].sort().map((id) => `${quoteToml(id)}={enabled=${enabled.get(id)}}`);
    argv = ["codex", "--profile", plugin.slug, ...(override.length > 0 ? ["-c", `plugins={${override.join(",")}}`] : [])];
  }
  outside.push({ label: `${display(agent)}'s own`, names: agent === "claude" ? ["built-in skills", "built-in plugins", "saved memory", "claude.ai connectors", "anything your organization manages"] : ["built-in skills", "anything your organization manages"] });
  return { profile: request.name, agent, argv, env, outside, blocked, notices: plugin.notices };
}
