const SCHEMAS = "https://agent-plugins.org/schemas/";

export const AGENT_PLUGIN_MCP_FILE = "mcp.json";

export function agentPluginMcpSchema(manifest: Record<string, unknown>): string | null {
  const schema = manifest.$schema;
  for (const version of ["1.0.0", "1.1.0"]) {
    if (schema === `${SCHEMAS}${version}/plugin.schema.json`) return `${SCHEMAS}${version}/mcp.schema.json`;
  }
  return null;
}
