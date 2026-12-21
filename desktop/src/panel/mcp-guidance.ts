// Pure, side-effect-free MCP connection troubleshooting guidance for the MCP Inspector.
// Never launches an agent, probes endpoints, reads credentials, persists results, or infers live status.
import type { HarnessId, McpServerRecord, McpTransportKind } from "../../../src/types.ts"

export const CONNECTION_NOT_CHECKED_LABEL = "Connection not checked" as const

export type McpHelpTopicId = "absent" | "auth-required" | "other-failure" | "connected"

export type McpConfigStateKind =
  | "enabled"
  | "off"
  | "stashed"
  | "read-only-on"
  | "read-only-off"
  | "needs-approval"
  | "changed"
  | "refused"
  | "still-active"
  | "approved-active"
  | "approved-inactive"

export interface McpConfigScope {
  established: boolean
  kind: "user" | "library" | "unknown"
  label: string
  detail: string
}

export interface McpConfigState {
  kind: McpConfigStateKind
  configured: boolean
  label: string
  detail: string
}

export interface McpSameNameSource {
  id: string
  name: string
  agents: HarnessId[]
  scopeLabel: string
  configStateLabel: string
  relativePath: string
  sourceKind: "installed" | "library"
}

export interface McpHelpTopic {
  id: McpHelpTopicId
  title: string
  summary: string
  steps: string[]
}

export interface McpTransportGuidance {
  transport: McpTransportKind
  label: string
  guidance: string
}

export interface McpAgentGuidance {
  agent: HarnessId
  agentLabel: string
  supported: boolean
  commandToCheck: "/mcp" | null
  connectionStatus: "not-checked"
  connectionLabel: typeof CONNECTION_NOT_CHECKED_LABEL
  scope: McpConfigScope
  configState: McpConfigState
  headline: string
  steps: string[]
  clientLimitNote: string
  cliListNote: string | null
  transportGuidance: McpTransportGuidance
  helpTopics: McpHelpTopic[]
  sameNameSources: McpSameNameSource[]
  sameNameListAvailable: boolean
}

const DEFAULT_AGENT_LABELS: Partial<Record<HarnessId, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok Build",
  pi: "Pi",
  copilot: "GitHub Copilot CLI",
  kimi: "Kimi Code CLI",
  opencode: "OpenCode",
  cursor: "Cursor",
  custom: "Custom folders",
}

const INSTALLED_SOURCE_PREFIXES = new Set([
  "claude-json",
  "claude-settings",
  "codex",
  "grok",
  "cursor",
  "gemini",
  "opencode",
  "opencode-jsonc",
  "copilot",
  "copilot-mcp",
  "pi",
  "pi-settings",
])

function sourcePrefixOf(mcp: Pick<McpServerRecord, "id">): string {
  const idx = mcp.id.indexOf(":mcp:")
  return idx > 0 ? mcp.id.slice(0, idx) : ""
}

function resolveAgentLabel(agent: HarnessId, labels?: Record<string, string>): string {
  return DEFAULT_AGENT_LABELS[agent] ?? labels?.[agent] ?? agent
}

export function resolveMcpConfigScope(mcp: Pick<
  McpServerRecord,
  "id" | "sourceKind" | "relativePath" | "declaredIn" | "activeInProfiles"
>): McpConfigScope {
  if (mcp.sourceKind === "library") {
    if (mcp.declaredIn) {
      return {
        established: true,
        kind: "library",
        label: "Library pack (front matter)",
        detail: `Declared inside ${mcp.declaredIn} in a library pack, not a user or project MCP config file. Agents do not start tool servers declared in front matter.`,
      }
    }
    const profiles = mcp.activeInProfiles ?? []
    return {
      established: true,
      kind: "library",
      label: "Library pack",
      detail: profiles.length > 0
        ? `Stored in a library pack. Packdeck emits approved entries into generated profile plugin output for: ${profiles.join(", ")} (not directly into ~/.claude.json, .mcp.json, or config.toml).`
        : "Stored in a library pack, not placed in a user or project MCP config file or active profile plugin output.",
    }
  }

  const prefix = sourcePrefixOf(mcp)
  if (prefix === "claude-json") {
    return {
      established: true,
      kind: "user",
      label: "User scope (~/.claude.json)",
      detail: "Packdeck reads top-level mcpServers in ~/.claude.json. It does not scan project-keyed local entries inside ~/.claude.json or project .mcp.json files.",
    }
  }
  if (prefix === "claude-settings") {
    return {
      established: false,
      kind: "unknown",
      label: "Scope not established (settings.json)",
      detail: "Packdeck found this entry in settings.json. Claude Code documents local and user MCP entries in ~/.claude.json and project entries in .mcp.json (settings.json holds approvals and policy), so verify in the client whether this entry is read.",
    }
  }
  if (prefix === "codex") {
    return {
      established: true,
      kind: "user",
      label: "User scope (~/.codex/config.toml)",
      detail: "Packdeck reads user config in ~/.codex/config.toml. It does not scan project-scoped .codex/config.toml files, which Codex loads only in trusted projects.",
    }
  }
  if (prefix && INSTALLED_SOURCE_PREFIXES.has(prefix)) {
    return {
      established: true,
      kind: "user",
      label: `User config file (${mcp.relativePath})`,
      detail: `Packdeck read ${mcp.relativePath} from this client's user config folder. Project-level overrides, remote clients, and cloud sessions are not scanned.`,
    }
  }
  return {
    established: false,
    kind: "unknown",
    label: `Scope not established (${mcp.relativePath || "unknown source"})`,
    detail: "Packdeck could not establish whether this entry belongs to a user, local, or project config scope.",
  }
}

export function resolveMcpConfigState(mcp: Pick<
  McpServerRecord,
  "sourceKind" | "enabled" | "stashed" | "readOnlyReason" | "approvalStatus" | "refused" | "effectiveActive" | "activeInProfiles"
>): McpConfigState {
  if (mcp.sourceKind === "library") {
    if (mcp.refused || mcp.approvalStatus === "refused") {
      return {
        kind: "refused",
        configured: false,
        label: "Refused",
        detail: "Refused by Packdeck safety policy. It is not written into profile output and is not ready for the agent.",
      }
    }
    if (mcp.approvalStatus === "still-active") {
      return {
        kind: "still-active",
        configured: false,
        label: "Still active",
        detail: "An older copy is still active outside current approval. Review and remove or re-approve it before relying on it.",
      }
    }
    if (mcp.approvalStatus === "changed") {
      return {
        kind: "changed",
        configured: false,
        label: "Changed · re-approve",
        detail: "This server changed since it was last approved. Packdeck requires a fresh exact-byte approval before writing it again.",
      }
    }
    if (mcp.approvalStatus === "allowed") {
      const profiles = mcp.activeInProfiles ?? []
      if (mcp.effectiveActive) {
        return {
          kind: "approved-active",
          configured: true,
          label: "Approved · active in profile",
          detail: profiles.length > 0
            ? `Exact bytes approved and emitted into active profile output (${profiles.join(", ")}). The agent's live connection has not been checked.`
            : "Exact bytes approved and emitted into active output. The agent's live connection has not been checked.",
        }
      }
      return {
        kind: "approved-inactive",
        configured: false,
        label: "Approved · inactive",
        detail: "Exact bytes approved, but this server is not present in any active generated profile output.",
      }
    }
    return {
      kind: "needs-approval",
      configured: false,
      label: "Needs approval",
      detail: "Not approved yet. Packdeck omits unapproved library MCP servers from generated profile output.",
    }
  }

  if (mcp.stashed) {
    return {
      kind: "stashed",
      configured: false,
      label: "Stashed by Packdeck",
      detail: "Disabled by Packdeck and moved into its private stash record. Toggle it on or run Restore to put back the original config bytes.",
    }
  }
  if (mcp.readOnlyReason) {
    return mcp.enabled
      ? {
          kind: "read-only-on",
          configured: true,
          label: "Enabled on disk (read-only)",
          detail: "Present and enabled in the scanned config file, which Packdeck leaves read-only. The agent's live connection has not been checked.",
        }
      : {
          kind: "read-only-off",
          configured: false,
          label: "Off on disk (read-only)",
          detail: "Disabled in the scanned config file, which Packdeck leaves read-only. The agent will not treat this entry as enabled until it is changed in its own config.",
        }
  }
  return mcp.enabled
    ? {
        kind: "enabled",
        configured: true,
        label: "Enabled on disk",
        detail: "Present and enabled in the scanned config file. This does not confirm the server starts, authenticates, or connects.",
      }
    : {
        kind: "off",
        configured: false,
        label: "Off on disk",
        detail: "Present in the scanned config file, currently switched off.",
      }
}

export function resolveTransportGuidance(
  transport: McpTransportKind,
  agent: HarnessId,
): McpTransportGuidance {
  if (transport === "stdio") {
    return {
      transport,
      label: "stdio (local process)",
      guidance: agent === "codex"
        ? "Codex starts a stdio server as a local child process. Check that the command is installed on Codex's PATH, args and cwd exist, required env or env_vars are present, and inspect startup errors in Codex."
        : agent === "claude"
          ? "Claude Code starts a stdio server as a local child process. Check that the command is installed on Claude Code's PATH, args resolve in the same project folder, required env variables are set, and check exit or stderr errors in Claude Code."
          : "This transport starts a local child process. Check that the executable exists on the client's PATH, arguments and working directory resolve, required environment variables are set, and inspect startup errors in the client.",
    }
  }
  if (transport === "http") {
    return {
      transport,
      label: "HTTP (remote endpoint)",
      guidance: agent === "codex"
        ? "Codex reaches remote HTTP servers using Streamable HTTP. Check the HTTPS endpoint URL, reachability from your executor (local vs remote), TLS/network access, and OAuth or bearer/header settings in Codex."
        : agent === "claude"
          ? "Claude Code reaches remote HTTP servers over Streamable HTTP (JSON entries with a url need type \"http\" rather than an omitted type). Check URL reachability, TLS/network access, and OAuth or header settings in Claude Code."
          : "This transport connects to a remote HTTP endpoint. Check that the URL is reachable over TLS/network, uses the transport field this client expects, and has valid authentication configured in the client.",
    }
  }
  if (transport === "sse") {
    return {
      transport,
      label: "SSE (legacy remote endpoint)",
      guidance: agent === "codex"
        ? "Codex documents Streamable HTTP for remote servers rather than legacy SSE. Check whether this server exposes a Streamable HTTP URL, and verify network, TLS, and auth in Codex."
        : agent === "claude"
          ? "SSE is deprecated in Claude Code in favor of HTTP where available. Confirm the endpoint still serves SSE, verify network, TLS, and auth, or switch to the server's HTTP endpoint if provided."
          : "SSE is a legacy remote streaming transport. Confirm the server still serves SSE (or exposes Streamable HTTP instead), and verify network, TLS, and authentication in the client.",
    }
  }
  return {
    transport: "unknown",
    label: "Unknown transport",
    guidance: "Packdeck could not establish whether this entry uses stdio, HTTP, or SSE from the scanned config fields. Check the server's command, url, and type fields in the client's own documentation.",
  }
}

function buildHelpTopics(
  agent: HarnessId,
  agentLabel: string,
  scope: McpConfigScope,
  configState: McpConfigState,
  transportGuidance: McpTransportGuidance,
  sameNameSources: McpSameNameSource[],
): McpHelpTopic[] {
  const scopeSummary = scope.label
  const sameNameNote = sameNameSources.length > 0
    ? `Packdeck also sees ${sameNameSources.length} other ${sameNameSources.length === 1 ? "entry" : "entries"} named the same across scanned sources; compare scopes above before editing.`
    : null

  const stateHint = configState.configured
    ? null
    : `Current config state is "${configState.label}". Fix or approve that configuration state before expecting the client to load this server.`

  if (agent === "claude") {
    return [
      {
        id: "absent",
        title: "Server not listed",
        summary: `If ${agentLabel} does not list this server in /mcp, compare the session's project and scope against ${scopeSummary}.`,
        steps: [
          ...(stateHint ? [stateHint] : []),
          "Confirm you started Claude Code in the same project folder you expect to use.",
          "Claude Code precedence is local (project entries in ~/.claude.json), then project (.mcp.json), then user (top-level ~/.claude.json).",
          ...(scope.established
            ? [scope.kind === "library"
                ? "For library packs, confirm the entry is approved and active in a running profile; Packdeck does not write library servers directly into ~/.claude.json or .mcp.json."
                : "Project-scoped .mcp.json entries require workspace trust and approval, and enterprise policy can hide or block servers."]
            : ["Because Packdeck found this entry in settings.json rather than ~/.claude.json or .mcp.json, confirm whether Claude Code loads MCP definitions from that file."]),
          ...(sameNameNote ? [sameNameNote] : []),
        ],
      },
      {
        id: "auth-required",
        title: "Authentication required",
        summary: "If Claude Code asks for authentication, sign in through Claude Code itself.",
        steps: [
          "For OAuth remote servers, complete sign-in inside /mcp or run claude mcp login <server-name> in your own terminal.",
          "For header or environment-based credentials, verify the expected variable is set in the environment where Claude Code runs.",
          "Packdeck never reads, copies, tests, or forwards credentials.",
        ],
      },
      {
        id: "other-failure",
        title: "Other client-reported failure",
        summary: "Read the status message Claude Code reports and match it to the server's transport.",
        steps: [
          "Open the server entry inside /mcp to read Claude Code's own error text (Packdeck does not collect or parse logs).",
          transportGuidance.guidance,
          "If the server is blocked or rejected by settings or policy, review that decision in Claude Code before retrying.",
        ],
      },
      {
        id: "connected",
        title: "Client reports connected",
        summary: "No change is needed in Packdeck.",
        steps: [
          "That status belongs to the Claude Code session where you ran /mcp.",
          "Packdeck does not record or display live connection results, so this panel keeps showing Connection not checked.",
        ],
      },
    ]
  }

  if (agent === "codex") {
    return [
      {
        id: "absent",
        title: "Server not listed",
        summary: `If ${agentLabel} does not list this server in /mcp, compare the session's project and scope against ${scopeSummary}.`,
        steps: [
          ...(stateHint ? [stateHint] : []),
          "Confirm you started Codex in the same project folder you expect to use.",
          "Codex reads user servers from ~/.codex/config.toml and project servers from .codex/config.toml only when the project is trusted.",
          ...(scope.kind === "library"
            ? ["For library packs, confirm the entry is approved and active in a running profile; Packdeck does not write library servers directly into ~/.codex/config.toml."]
            : []),
          ...(sameNameNote ? [sameNameNote] : []),
        ],
      },
      {
        id: "auth-required",
        title: "Authentication required",
        summary: "If Codex asks for authentication, sign in through Codex itself.",
        steps: [
          "For OAuth remote servers, run codex mcp login <server-name> in your own terminal (add --no-browser when there is no local browser).",
          "For bearer token or header auth, verify the configured environment variable name is available to Codex.",
          "Packdeck never reads, copies, tests, or forwards credentials.",
        ],
      },
      {
        id: "other-failure",
        title: "Other client-reported failure",
        summary: "Read the status message Codex reports and match it to the server's transport.",
        steps: [
          "Check the server error inside Codex's /mcp view (Packdeck does not collect or parse logs).",
          transportGuidance.guidance,
        ],
      },
      {
        id: "connected",
        title: "Client reports connected",
        summary: "No change is needed in Packdeck.",
        steps: [
          "That status belongs to the Codex session where you ran /mcp.",
          "Packdeck does not record or display live connection results, so this panel keeps showing Connection not checked.",
        ],
      },
    ]
  }

  return [
    {
      id: "absent",
      title: "Server not listed",
      summary: `If ${agentLabel} does not list this server, check its own MCP status view and compare against ${scopeSummary}.`,
      steps: [
        ...(stateHint ? [stateHint] : []),
        `Confirm ${agentLabel} reads ${mcpScopePathHint(scope)} for the project or workspace you opened.`,
        ...(sameNameNote ? [sameNameNote] : []),
      ],
    },
    {
      id: "auth-required",
      title: "Authentication required",
      summary: `If ${agentLabel} asks for authentication, sign in through ${agentLabel} itself.`,
      steps: [
        `Complete sign-in or token setup in ${agentLabel}'s own settings or CLI.`,
        "Packdeck never reads, copies, tests, or forwards credentials.",
      ],
    },
    {
      id: "other-failure",
      title: "Other client-reported failure",
      summary: `Read the error reported by ${agentLabel} and match it to the server's transport.`,
      steps: [
        `Packdeck does not collect or parse logs for ${agentLabel}; inspect the error inside that client.`,
        transportGuidance.guidance,
      ],
    },
    {
      id: "connected",
      title: "Client reports connected",
      summary: "No change is needed in Packdeck.",
      steps: [
        `That status belongs only to ${agentLabel}'s live session.`,
        "Packdeck does not record or display live connection results, so this panel keeps showing Connection not checked.",
      ],
    },
  ]
}

function mcpScopePathHint(scope: McpConfigScope): string {
  if (scope.kind === "library") return "Packdeck's generated profile output"
  return scope.label
}

export function buildMcpConnectionGuidance(
  mcp: McpServerRecord,
  selectedAgent: HarnessId,
  allMcpServers?: McpServerRecord[],
  labels?: Record<string, string>,
): McpAgentGuidance {
  const agentLabel = resolveAgentLabel(selectedAgent, labels)
  const scope = resolveMcpConfigScope(mcp)
  const configState = resolveMcpConfigState(mcp)
  const transportGuidance = resolveTransportGuidance(mcp.transport, selectedAgent)
  const sameNameListAvailable = Array.isArray(allMcpServers)
  const sameNameSources: McpSameNameSource[] = sameNameListAvailable
    ? allMcpServers
        .filter((other) => other.id !== mcp.id && other.name.toLowerCase() === mcp.name.toLowerCase())
        .sort((a, b) => a.sourceKind.localeCompare(b.sourceKind) || a.relativePath.localeCompare(b.relativePath) || a.id.localeCompare(b.id))
        .map((other) => ({
          id: other.id,
          name: other.name,
          agents: other.harnesses,
          scopeLabel: resolveMcpConfigScope(other).label,
          configStateLabel: resolveMcpConfigState(other).label,
          relativePath: other.relativePath,
          sourceKind: other.sourceKind,
        }))
    : []

  const helpTopics = buildHelpTopics(selectedAgent, agentLabel, scope, configState, transportGuidance, sameNameSources)

  if (selectedAgent === "claude") {
    return {
      agent: selectedAgent,
      agentLabel,
      supported: true,
      commandToCheck: "/mcp",
      connectionStatus: "not-checked",
      connectionLabel: CONNECTION_NOT_CHECKED_LABEL,
      scope,
      configState,
      headline: "Check this server inside Claude Code with /mcp",
      steps: [
        "Open a Claude Code terminal session in the same project folder you are working in.",
        "Type /mcp in that session to view live server status, pending project approvals, and auth prompts.",
        ...(configState.configured
          ? []
          : [`Note: Packdeck currently sees "${configState.label}" on disk, so fix or approve that state first if you expect this server to appear.`]),
      ],
      clientLimitNote: "Packdeck does not launch Claude Code or paste into it. Unspecified editors, remote clients, and cloud sessions may not read these same settings.",
      cliListNote: "Claude Code's claude mcp list checks health (and prints configuration decisions without connecting), whereas Codex's codex mcp list shows configuration. Packdeck never runs either command as a health probe.",
      transportGuidance,
      helpTopics,
      sameNameSources,
      sameNameListAvailable,
    }
  }

  if (selectedAgent === "codex") {
    return {
      agent: selectedAgent,
      agentLabel,
      supported: true,
      commandToCheck: "/mcp",
      connectionStatus: "not-checked",
      connectionLabel: CONNECTION_NOT_CHECKED_LABEL,
      scope,
      configState,
      headline: "Check this server inside Codex with /mcp",
      steps: [
        "Open a Codex terminal session in the same project folder you are working in.",
        "Type /mcp in the Codex composer to inspect enabled servers and auth prompts for that session.",
        ...(configState.configured
          ? []
          : [`Note: Packdeck currently sees "${configState.label}" on disk, so fix or approve that state first if you expect this server to appear.`]),
      ],
      clientLimitNote: "Packdeck does not launch Codex or paste into it. Unspecified editors, remote clients, and cloud sessions may not read these same settings.",
      cliListNote: "Codex's codex mcp list shows configured servers, not a cross-agent health check (unlike Claude Code's claude mcp list). Packdeck never runs either command as a health probe.",
      transportGuidance,
      helpTopics,
      sameNameSources,
      sameNameListAvailable,
    }
  }

  return {
    agent: selectedAgent,
    agentLabel,
    supported: false,
    commandToCheck: null,
    connectionStatus: "not-checked",
    connectionLabel: CONNECTION_NOT_CHECKED_LABEL,
    scope,
    configState,
    headline: `Guided connection check is not available for ${agentLabel}`,
    steps: [
      `Packdeck only includes terminal check steps for Claude Code and Codex. Check this server inside ${agentLabel}'s own MCP status view.`,
    ],
    clientLimitNote: `Packdeck does not launch ${agentLabel} or paste into it, and does not claim unspecified editors, remote clients, or cloud sessions read these same settings.`,
    cliListNote: null,
    transportGuidance,
    helpTopics,
    sameNameSources,
    sameNameListAvailable,
  }
}
