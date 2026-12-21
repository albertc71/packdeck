import fs from "node:fs";
import path from "node:path";
import { defaultHomes } from "../src/paths.ts";

export const linearUrl = "https://mcp.linear.app/mcp";
export const linearSpec = Buffer.from(JSON.stringify({ name: "linear", transport: "http", url: linearUrl }) + "\n");

// root is made real first: a Windows temporary folder can be named by a short alias, and the translator refuses a
// destination whose real path is spelled differently from the one it was given.
export function translationSettings(scratch: string) {
  const root = fs.realpathSync.native(scratch);
  const homes = defaultHomes(root);
  fs.mkdirSync(homes.claude, { recursive: true });
  const files = {
    claude: path.join(root, ".claude.json"),
    codex: path.join(homes.codex, "config.toml"),
    grok: path.join(homes.grok, "config.toml"),
    antigravity: path.join(homes.gemini, "mcp_config.json"),
    opencode: path.join(homes.opencode!, "opencode.jsonc"),
    "gemini-cli": path.join(homes.geminiCli!, "settings.json"),
  };
  const current = {
    claude: '{\r\n  "hasCompletedOnboarding": true,\r\n  "mcpServers": {"sentry": {"type":"http","url":"https://mcp.sentry.dev/mcp"}}\r\n}\r\n',
    codex: '# Work profile\r\nmodel = "gpt-5.4"\r\n[mcp_servers.sentry]\r\nurl = "https://mcp.sentry.dev/mcp"',
    grok: '# Work profile\n[mcp_servers.sentry]\nurl = "https://mcp.sentry.dev/mcp"\n',
    antigravity: '{"mcpServers":{"sentry":{"serverUrl":"https://mcp.sentry.dev/mcp"}}}\n',
    opencode: '{\n  // Work profile\n  "mcp": {"sentry":{"type":"remote","url":"https://mcp.sentry.dev/mcp"},},\n}\n',
    "gemini-cli": '{\n  "general": {"preferredEditor":"vim"}\n}\n',
  };
  for (const key of Object.keys(files) as Array<keyof typeof files>) {
    const file = files[key];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, current[key]);
  }
  return { homes, files, current };
}
