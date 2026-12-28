export const AGENT_PLUGIN_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";
export const AGENT_PLUGIN_SCHEMA_1_0 = `${AGENT_PLUGIN_SCHEMA_PREFIX}1.0.0/plugin.schema.json`;

export const AGENT_PLUGIN_MCP_FILE = "mcp.json";

export function agentPluginMcpSchema(manifest: Record<string, unknown>): string | null {
  const schema = manifest.$schema;
  for (const version of ["1.0.0", "1.1.0"]) {
    if (schema === `${AGENT_PLUGIN_SCHEMA_PREFIX}${version}/plugin.schema.json`) return `${AGENT_PLUGIN_SCHEMA_PREFIX}${version}/mcp.schema.json`;
  }
  return null;
}

// Agent Plugins has hooks from 1.1.0 on. A 1.0.0 package has no schema for them.
export function agentPluginHooksSchema(manifest: Record<string, unknown>): string | undefined {
  return manifest.$schema === `${AGENT_PLUGIN_SCHEMA_PREFIX}1.1.0/plugin.schema.json`
    ? `${AGENT_PLUGIN_SCHEMA_PREFIX}1.1.0/hooks.schema.json`
    : undefined;
}
