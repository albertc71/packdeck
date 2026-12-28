import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agentFolders } from "./closed-folders.ts";
import { MAX_SCAN_FILE_BYTES, RAW_MCP_FILE_BYTES } from "./mcp.ts";
import { installedCommandRoots, libraryRoot, resolveHarnessHomes } from "./paths.ts";
import type { Homes } from "./types.ts";

// What a refresh reads: the snapshot, the draft list, and what the screens ask for again after each snapshot. The live
// watcher follows files and folders, and a change to nothing else refreshes the panel. test/rebuild-reads.test.ts traces
// a refresh and fails for a path no field here covers.
export interface RebuildReads {
  // Followed one by one, whether they exist yet or not.
  files: string[];
  // The scripts that hooks in the agents' settings start, followed like files wherever they are.
  scripts: string[];
  // Followed only by whether they are there: the plugin manifests that decide where the open hook's screen finds a script.
  markers: string[];
  // Followed by what is directly in them. What lies deeper, such as a skill's own files, needs Refresh.
  folders: string[];
  // Read, but never followed. Each says why. itself: only the file or folder's metadata is checked, not its contents.
  // emptiness: also whether the folder holds anything at all, and when it is gone the same of the nearest folder above it.
  unfollowed: Array<{ path: string; why: string; itself?: true; emptiness?: true }>;
  // Claude Code rewrites this file all day. Only the tool servers in it count.
  claudeJson: string;
}

const PACKDECK_FILES = [
  "approvals.json", "bindings.json", "codex-profile-files.json", "disabled-hooks.json", "disabled-mcp.json", "held-names.json", "plugin-history.json", "plugins.json",
  "profiles.json", "refusals.json", "settings.json", "state.json", "switch-receipts.json", "switches.json", "tags.json", "translated-mcp.json",
  path.join("disabled", "entities.json"), path.join("disabled", "manifest.json"),
];

// crew says whether the crew reader is on: it reads the person's own .claude and .agents folders wherever the
// environment points Packdeck. checked holds the hook and agent folders of agents the person added. scripts, markers
// and shells come from settings hooks. programLookups includes the programs pinned in published copies, even outside
// the current searchPath. slugs names the plugins of the profiles that are on.
export function rebuildReads(
  homes: Homes,
  { crew = false, checked = [], scripts = [], markers = [], programLookups = [], shells = [], searchPath = [], slugs = [] }:
    { crew?: boolean; checked?: string[]; scripts?: string[]; markers?: string[]; programLookups?: string[]; shells?: string[]; searchPath?: string[]; slugs?: string[] } = {},
): RebuildReads {
  const at = resolveHarnessHomes(homes);
  const homeFolders = [at.claude, at.codex, at.gemini, at.geminiCli, at.grok, at.pi, at.copilot, at.kimi, at.kimiCode, at.opencode, at.cursor, at.agents];
  const inHome = (home: string, ...names: string[]) => names.map((name) => path.join(home, name));
  const files = [
    ...inHome(homes.packdeck, ...PACKDECK_FILES),
    ...inHome(at.claude, "CLAUDE.md", "settings.json", "settings.local.json", path.join("plugins", "installed_plugins.json")),
    ...inHome(at.codex, "AGENTS.md", "AGENTS.override.md", "config.toml", "hooks.json"),
    // Antigravity also loads the GEMINI.md above its own config folder.
    ...(path.basename(at.gemini) === "config" ? inHome(path.dirname(at.gemini), "GEMINI.md") : []),
    ...inHome(at.gemini, "GEMINI.md", "config.json", "hooks.json", "mcp_config.json", "skills.json"),
    ...inHome(at.geminiCli, "GEMINI.md", "settings.json"),
    ...inHome(at.grok, "AGENTS.md", "config.toml", "managed_config.toml", "managed_config_cache.json", "requirements.toml", "requirements.toml.sig", "disabled-hooks"),
    ...(at.grokSystem ? inHome(at.grokSystem, "managed_config.toml", "requirements.toml") : []),
    ...inHome(at.pi, "AGENTS.md", "mcp.json", "settings.json"),
    ...inHome(at.copilot, "copilot-instructions.md", "hooks.json", "mcp-config.json", "mcp.json"),
    ...inHome(at.kimi, "config.toml"),
    ...inHome(at.kimiCode, "config.toml"),
    ...inHome(at.opencode, "AGENTS.md", "opencode.json", "opencode.jsonc"),
    ...inHome(at.cursor, "hooks.json", "mcp.json"),
    ...inHome(at.agents, "AGENTS.md"),
    // Grok Build checks the original user settings before Claude import, and the crew reader and the desktop app's saved
    // copies are read here too, wherever Claude Code's home has moved.
    ...inHome(path.join(at.userHome, ".claude"), "settings.json", path.join("plugins", "installed_plugins.json")),
  ];
  const folders = [
    libraryRoot(homes.packdeck),
    path.join(homes.packdeck, "drafts"),
    path.join(homes.packdeck, "staged-sets"),
    ...homes.skillRoots.map((root) => root.path),
    ...[at.codex, at.grok, at.copilot, at.kimi, at.kimiCode, at.cursor, at.opencode].map((home) => path.join(home, "hooks")),
    ...[at.claude, at.codex, at.gemini, at.grok, at.pi, at.copilot, at.kimi, at.kimiCode, at.cursor, at.agents, at.opencode].map((home) => path.join(home, "agents")),
    path.join(at.opencode, "agent"),
    path.join(at.grok, "personas"),
    ...installedCommandRoots(homes).map(({ folder }) => folder),
    path.join(at.pi, "extensions"),
    path.join(at.opencode, "plugins"),
    // An agent's own plugin put here shows under third-party plugins with no setting naming it.
    ...[at.gemini, at.grok].map((home) => path.join(home, "plugins")),
    // Codex keeps its copies of the profiles' plugins here, each in a folder of its own. Installing one again leaves its
    // settings as they were and only a new version in that folder.
    ...["", ...slugs].map((slug) => path.join(at.codex, "plugins", "cache", "packdeck", slug)),
    ...[at.claude, at.cursor].map((home) => path.join(home, "rules")),
    ...(crew ? [path.join(at.userHome, ".agents", "skills"), path.join(at.userHome, ".claude", "skills")] : []),
  ];
  const unfollowed = [
    { path: path.join(homes.packdeck, "generated"), why: "Packdeck writes these copies of its profiles together with files that are followed" },
    { path: path.join(homes.packdeck, "commands"), why: "an unfinished agent command hides Deduplicate, and once it ends the button is back at the next refresh" },
    { path: path.join(homes.packdeck, "agent-installs.json"), why: "Home checks the last successful install with the settings and Codex cache that are followed" },
    ...[...new Set([at.claude, path.join(at.userHome, ".claude"), at.codex])].map((home) => ({ path: path.join(home, "plugins"), why: "Refresh checks whether the folder opens; the settings, Claude Code catalog and Codex's copies of the profiles are followed separately" })),
    { path: path.join(homes.packdeck, "threads"), why: "only Packdeck writes a conversation, and its screen reads it when it opens" },
    { path: path.join(homes.packdeck, "agents"), why: "plugins.json names each agent logo by its digest" },
    { path: path.join(homes.packdeck, "disabled"), why: "entities.json and manifest.json, both followed, name everything moved here" },
    ...checked.map((folder) => ({ path: folder, why: "only checked to be a plain folder, and nothing in it is shown" })),
    ...[...new Set(agentFolders(homes))].map((home) => ({ path: home, why: "an agent whose folder is missing or holds nothing is found at the next refresh; following it would take in the person's whole home folder", itself: true as const, emptiness: true as const })),
    ...[...new Set([...homeFolders, path.join(at.claude, "hooks"), ...homes.skillRoots.filter((root) => !root.custom).map((root) => path.dirname(root.path))])].map((home) => ({ path: path.join(home, "skills"), why: "looked up by name only to learn whether the folder it is in can be opened", itself: true as const })),
    // The top folder of a disk is left out: it is never a link, so no refresh looks at it.
    ...[...new Set(homes.skillRoots.filter((root) => root.custom).map((root) => path.dirname(root.path)))].filter((folder) => folder !== path.dirname(folder)).map((folder) => ({ path: folder, why: "only looked at to learn whether a skills folder the person added lies in a linked folder", itself: true as const })),
    ...searchPath.map((folder) => ({ path: folder, why: "a program a hook starts by name is only located, to tell equal hooks apart" })),
    ...programLookups.map((path) => ({ path, why: "only its spelling or folder links are checked, to tell equal hooks apart", itself: true as const })),
    ...shells.map((file) => ({ path: file, why: "only looked for, to tell whether Git Bash starts Claude Code's hooks", itself: true as const })),
    { path: path.join(homes.packdeck, ".plugin-write.json"), why: "the journal of a write that is still running" },
    { path: path.join(homes.packdeck, ".plugin-waiting.json"), why: "what a write still owes in an agent's folder that closed, which the next write looks at" },
  ];
  return {
    files: [...new Set(files)],
    scripts: scripts.filter((file) => !files.includes(file)),
    markers: markers.filter((file) => !files.includes(file) && !scripts.includes(file)),
    folders: [...new Set(folders)],
    unfollowed,
    claudeJson: path.join(at.userHome, ".claude.json"),
  };
}

// One digest of the tool servers in .claude.json, those of the person and those of each project, so its history can
// grow without counting as a change. null when the file could not be read whole, which says nothing about a change.
export function claudeServersDigest(file: string): string | null {
  let text: string;
  // The list of tool servers leaves out a link and a file over its limit; the marks for servers that differ between
  // agents are read from both.
  let marksOnly: boolean;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return "not a file";
    if (stat.size > RAW_MCP_FILE_BYTES) return "too large";
    marksOnly = stat.size > MAX_SCAN_FILE_BYTES || fs.lstatSync(file).isSymbolicLink();
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : null;
  }
  try {
    const settings = JSON.parse(text) as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown } | null> } | null;
    const projects = Object.entries(settings?.projects ?? {})
      .flatMap(([folder, project]) => project?.mcpServers === undefined ? [] : [[folder, project.mcpServers]]);
    return createHash("sha256").update(JSON.stringify([marksOnly, settings?.mcpServers, projects])).digest("hex");
  } catch {
    return null;
  }
}
