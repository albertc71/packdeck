// Shared fixture for Restore leftover tests (engine and panel) using the existing Claude Code stand-in.
import fs from "node:fs";
import path from "node:path";
import type { Homes } from "../src/types.ts";
import { agents, edit, writeJson } from "./agent-commands.ts";

export interface ToolkitPackOptions {
  name?: string;
  skill?: string;
  guardScript?: string;
  formatScript?: string;
  serverName?: string;
}

export function writeRestoreToolkitPack(packDir: string, options: ToolkitPackOptions = {}): void {
  const name = options.name ?? "toolkit";
  const skill = options.skill ?? "review-pr";
  const guard = options.guardScript ?? "guard.js";
  const format = options.formatScript ?? "format.js";
  const server = options.serverName ?? "notes";
  const files: Record<string, string> = {
    ".claude-plugin/plugin.json": JSON.stringify({ name, version: "1.0.0" }),
    [`skills/${skill}/SKILL.md`]: `---\nname: ${skill}\ndescription: Helps with ${skill.replaceAll("-", " ")}.\n---\n\nCheck the diff.\n`,
    "hooks/hooks.json": JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${guard}"` }] }],
        PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${format}"` }] }],
      },
    }, null, 2),
    [`hooks/${guard}`]: "process.exit(0);\n",
    [`hooks/${format}`]: "process.exit(0);\n",
    ".mcp.json": JSON.stringify({
      mcpServers: {
        [server]: { command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/servers/${server}.js`] },
        [`${server}-docs`]: { url: `https://${server}.example.invalid/mcp` },
      },
    }, null, 2),
    [`servers/${server}.js`]: "process.stdin.resume();\n",
  };
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(packDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
}

export function writeSkillFolder(root: string, name: string, description = "Personal skill."): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n\nKeep me.\n`);
  return dir;
}

export function ensureClaudeSettings(claudeHome: string): void {
  const file = path.join(claudeHome, "settings.json");
  if (!fs.existsSync(file)) {
    writeJson(file, {
      enabledPlugins: {},
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo own" }] }] },
    });
  }
}

export function addExtraClaudePlugin(claudeHome: string): void {
  const installedFile = path.join(claudeHome, "plugins", "installed_plugins.json");
  edit(installedFile, (data) => {
    data.plugins["other@official"] = [{ scope: "user", installPath: path.join(claudeHome, "plugins", "cache", "other"), version: "1.0.0" }];
  });
}

export function restoreAgentRunner(homes: Homes, refused: { agent?: string } = {}, sent: string[] = []) {
  return agents(homes, refused, sent);
}
