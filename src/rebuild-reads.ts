import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { installedCommandRoots, libraryRoot, resolveHarnessHomes } from "./paths.ts";
import type { Homes } from "./types.ts";

// What a snapshot and the draft list read: the live watcher follows files and folders, and a change to nothing else
// refreshes the panel. test/rebuild-reads.test.ts traces a rebuild and fails for a path no field here covers.
export interface RebuildReads {
  // Followed one by one, whether they exist yet or not.
  files: string[];
  // Followed by what is directly in them. What lies deeper, such as a skill's own files, needs Refresh.
  folders: string[];
  // Read, but never followed. Each says why.
  unfollowed: Array<{ path: string; why: string }>;
  // Claude Code rewrites this file all day. Only the tool servers in it count.
  claudeJson: string;
}

const PACKDECK_FILES = [
  "approvals.json", "bindings.json", "disabled-hooks.json", "disabled-mcp.json", "plugins.json",
  "profiles.json", "settings.json", "state.json", "switches.json", "tags.json",
  path.join("disabled", "entities.json"), path.join("disabled", "manifest.json"),
];

// crew says whether the crew reader is on: it reads the person's own .claude and .agents folders wherever the
// environment points Packdeck. checked holds the hook and agent folders of agents the person added.
export function rebuildReads(homes: Homes, { crew = false, checked = [] }: { crew?: boolean; checked?: string[] } = {}): RebuildReads {
  const at = resolveHarnessHomes(homes);
  const inHome = (home: string, ...names: string[]) => names.map((name) => path.join(home, name));
  const files = [
    ...inHome(homes.packdeck, ...PACKDECK_FILES),
    ...inHome(at.claude, "settings.json", "settings.local.json", path.join("plugins", "installed_plugins.json")),
    ...inHome(at.codex, "config.toml", "hooks.json"),
    ...inHome(at.gemini, "config.json", "hooks.json", "mcp_config.json", "skills.json"),
    ...inHome(at.geminiCli, "settings.json"),
    ...inHome(at.grok, "config.toml", "managed_config.toml", "managed_config_cache.json", "requirements.toml", "requirements.toml.sig", "disabled-hooks"),
    ...(at.grokSystem ? inHome(at.grokSystem, "managed_config.toml", "requirements.toml") : []),
    ...inHome(at.pi, "mcp.json", "settings.json"),
    ...inHome(at.copilot, "hooks.json", "mcp-config.json", "mcp.json"),
    ...inHome(at.kimi, "config.toml"),
    ...inHome(at.kimiCode, "config.toml"),
    ...inHome(at.opencode, "opencode.json", "opencode.jsonc"),
    ...inHome(at.cursor, "hooks.json", "mcp.json"),
    ...inHome(at.agents, "hooks.json"),
    ...(crew ? inHome(path.join(at.userHome, ".claude"), "settings.json", path.join("plugins", "installed_plugins.json")) : []),
  ];
  const folders = [
    libraryRoot(homes.packdeck),
    path.join(homes.packdeck, "drafts"),
    ...homes.skillRoots.map((root) => root.path),
    ...[at.codex, at.gemini, at.grok, at.copilot, at.kimi, at.kimiCode, at.cursor, at.agents, at.opencode].map((home) => path.join(home, "hooks")),
    ...[at.claude, at.codex, at.gemini, at.grok, at.pi, at.copilot, at.kimi, at.kimiCode, at.cursor, at.agents, at.opencode].map((home) => path.join(home, "agents")),
    path.join(at.opencode, "agent"),
    path.join(at.grok, "personas"),
    ...installedCommandRoots(homes).map(({ folder }) => folder),
    path.join(at.pi, "extensions"),
    path.join(at.opencode, "plugins"),
    ...(crew ? [path.join(at.userHome, ".agents", "skills"), path.join(at.userHome, ".claude", "skills")] : []),
  ];
  const ownCopies = "Packdeck writes these copies of its profiles together with files that are followed";
  const unfollowed = [
    { path: path.join(homes.packdeck, "generated"), why: ownCopies },
    ...[at.claude, at.codex].map((home) => ({ path: path.join(home, "plugins", "cache"), why: "a plugin put here or taken away is also named in the agent's followed settings" })),
    ...[at.gemini, at.grok].map((home) => ({ path: path.join(home, "plugins"), why: ownCopies })),
    { path: path.join(homes.packdeck, "threads"), why: "only Packdeck writes a conversation, and its screen reads it when it opens" },
    { path: path.join(homes.packdeck, "agents"), why: "plugins.json names each agent logo by its digest" },
    { path: path.join(homes.packdeck, "disabled"), why: "entities.json and manifest.json, both followed, name everything moved here" },
    ...checked.map((folder) => ({ path: folder, why: "only checked to be a plain folder, and nothing in it is shown" })),
    { path: path.join(homes.packdeck, ".plugin-write.json"), why: "the journal of a write that is still running" },
  ];
  return {
    files: [...new Set(files)],
    folders: [...new Set(folders)],
    unfollowed,
    claudeJson: path.join(at.userHome, ".claude.json"),
  };
}

// Above this size a rebuild does not read .claude.json at all, so crossing it changes what the panel shows.
const REBUILD_JSON_BYTES = 2 * 1024 * 1024;
const LARGEST_JSON_BYTES = 64 * 1024 * 1024;

// One digest of the tool servers in .claude.json, those of the person and those of each project, so its history can
// grow without counting as a change. null when the file could not be read whole, which says nothing about a change.
export function claudeServersDigest(file: string): string | null {
  let text: string;
  let size: number;
  try {
    const stat = fs.lstatSync(file);
    // The rebuild leaves a link alone.
    if (!stat.isFile()) return "not a file";
    if (stat.size > LARGEST_JSON_BYTES) return "too large";
    size = stat.size;
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
  try {
    const settings = JSON.parse(text) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown } | null> } | null;
    const projects = Object.entries(settings?.projects ?? {})
      .flatMap(([folder, project]) => project?.mcpServers === undefined ? [] : [[folder, project.mcpServers]]);
    return createHash("sha256").update(JSON.stringify([size > REBUILD_JSON_BYTES, settings?.mcpServers, projects])).digest("hex");
  } catch {
    return null;
  }
}
