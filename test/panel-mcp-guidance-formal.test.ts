// Bounded formal check for MCP connection guidance invariants in the MCP Inspector.
// Source: every scanned installed source prefix and library approval state keeps config scope honest, marks only
// enabled/unstashed or approved-active entries configured, does not infer agent loading for read-only off entries,
// restricts /mcp and CLI list notes to Claude Code and Codex, emits all four help topics, and leaks no secret fields.
import assert from "node:assert/strict";
import test from "node:test";
import { mcpStateBadgeText, mcpStatusLabel } from "../desktop/src/panel/hub-shared.ts";
import {
  buildMcpConnectionGuidance,
  resolveTransportGuidance,
} from "../desktop/src/panel/mcp-guidance.ts";
import type { HarnessId, McpServerRecord, McpTransportKind } from "../src/types.ts";

const ALL_HARNESSES: HarnessId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
  "pi",
  "copilot",
  "kimi",
  "opencode",
  "cursor",
  "custom",
];
const ALL_TRANSPORTS: McpTransportKind[] = ["stdio", "http", "sse", "unknown"];
const INSTALLED_PREFIXES = [
  { prefix: "claude-json", relativePath: ".claude.json", expectedKind: "user", established: true },
  { prefix: "claude-settings", relativePath: "settings.json", expectedKind: "unknown", established: false },
  { prefix: "codex", relativePath: "config.toml", expectedKind: "user", established: true },
  { prefix: "grok", relativePath: "config.toml", expectedKind: "user", established: true },
  { prefix: "cursor", relativePath: "mcp.json", expectedKind: "user", established: true },
  { prefix: "gemini", relativePath: "mcp_config.json", expectedKind: "user", established: true },
  { prefix: "opencode", relativePath: "opencode.json", expectedKind: "user", established: true },
  { prefix: "opencode-jsonc", relativePath: "opencode.jsonc", expectedKind: "user", established: true },
  { prefix: "copilot", relativePath: "mcp-config.json", expectedKind: "user", established: true },
  { prefix: "copilot-mcp", relativePath: "mcp.json", expectedKind: "user", established: true },
  { prefix: "pi", relativePath: "mcp.json", expectedKind: "user", established: true },
  { prefix: "pi-settings", relativePath: "settings.json", expectedKind: "user", established: true },
  { prefix: "other-source", relativePath: "custom.json", expectedKind: "unknown", established: false },
] as const;

const SECRET_SENTINEL = "SUPER_SECRET_GUIDANCE_TOKEN_4242";

function makeRecord(overrides: Partial<McpServerRecord>): McpServerRecord {
  return {
    id: "claude-json:mcp:example",
    name: "example",
    transport: "http",
    storage: "json-mcp-servers",
    sourceKind: "installed",
    rootId: "claude",
    packId: "installed:claude",
    command: `secret-cmd --token ${SECRET_SENTINEL}`,
    args: ["--api-key", SECRET_SENTINEL],
    url: `https://example.test/mcp?token=${SECRET_SENTINEL}`,
    host: "example.test",
    envKeys: ["API_KEY"],
    env: { API_KEY: SECRET_SENTINEL },
    headerKeys: ["Authorization"],
    headers: { Authorization: `Bearer ${SECRET_SENTINEL}` },
    writes: { claude: { env: { API_KEY: SECRET_SENTINEL } } },
    sourceFile: `/home/user/.claude.json/${SECRET_SENTINEL}`,
    relativePath: ".claude.json",
    harnesses: ["claude"],
    states: [{ harness: "claude", status: "on", canToggle: true, mode: "stash" }],
    enabled: true,
    sha256: "a".repeat(64),
    duplicateStatus: { status: "unique" },
    ...overrides,
  };
}

// Rule (bounded check):
// For every scanned installed source prefix (13) x enabled/stashed/readOnly (8) x agent (10) x transport (4)
// and every library approvalStatus (6) x refused (2) x effectiveActive (2) x declaredIn (2) x agent (10) x transport (4),
// guidance restricts /mcp and CLI list notes strictly to Claude Code and Codex, derives scope without claiming
// unestablished sources are documented user/project scopes, never marks off/stashed/unapproved/unread/changed/
// refused/still-active/inactive entries as configured or ready, says only of a server known to have no yes that it needs
// one, never claims read-only off entries will not be loaded by the agent, always emits all 4 help topics, and never
// exposes secret values from record fields.
test("bounded check: MCP connection guidance invariants hold across all installed and library state combinations", () => {
  const bools = [false, true] as const;
  const approvalStatuses = ["needs-yes", "allowed", "unread", "changed", "refused", "still-active"] as const;
  let installedCases = 0;
  let libraryCases = 0;

  for (const src of INSTALLED_PREFIXES) {
    for (const enabled of bools) {
      for (const stashed of bools) {
        for (const readOnly of bools) {
          for (const agent of ALL_HARNESSES) {
            for (const transport of ALL_TRANSPORTS) {
              installedCases++;
              const rec = makeRecord({
                id: `${src.prefix}:mcp:svc`,
                name: "svc",
                sourceKind: "installed",
                relativePath: src.relativePath,
                harnesses: [agent],
                transport,
                enabled,
                stashed,
                readOnlyReason: readOnly ? "Disabled externally" : undefined,
              });
              const guidance = buildMcpConnectionGuidance(rec, agent, [rec]);
              const serialized = JSON.stringify(guidance);

              assert.equal(guidance.scope.kind, src.expectedKind);
              assert.equal(guidance.scope.established, src.established);
              assert.equal(guidance.configState.configured, !stashed && enabled);
              assert.doesNotMatch(guidance.configState.label, /\b(ready|connected)\b/i);
              assert.doesNotMatch(guidance.configState.detail, /will not (?:treat|load)/i);
              assert.equal(guidance.sameNameSources.length, 0);
              assert.deepEqual(guidance.helpTopics.map((t) => t.id), ["absent", "auth-required", "other-failure", "connected"]);
              assert.equal(serialized.includes(SECRET_SENTINEL), false);

              const expectedSupported = agent === "claude" || agent === "codex";
              assert.equal(guidance.supported, expectedSupported);
              assert.equal(guidance.cliListNote !== null, expectedSupported);
              if (!expectedSupported) {
                assert.doesNotMatch(serialized, /\/mcp|claude mcp|codex mcp/i);
              }
            }
          }
        }
      }
    }
  }

  for (const approvalStatus of approvalStatuses) {
    for (const hasRefused of bools) {
      for (const effectiveActive of bools) {
        for (const hasDeclaredIn of bools) {
          for (const agent of ALL_HARNESSES) {
            for (const transport of ALL_TRANSPORTS) {
              libraryCases++;
              const listed: HarnessId[] = ["claude", "codex", "grok"];
              const rec = makeRecord({
                id: "library:demo:.:.mcp.json:svc",
                name: "svc",
                sourceKind: "library",
                storage: "library-part",
                relativePath: ".mcp.json",
                harnesses: listed,
                states: listed.map((harness) => ({ harness, status: approvalStatus, canToggle: false, mode: "approval" })),
                transport,
                approvalStatus,
                refused: hasRefused ? "Refused by policy" : null,
                effectiveActive,
                activeInProfiles: effectiveActive ? ["Work"] : [],
                declaredIn: hasDeclaredIn ? "skills/foo/SKILL.md" : undefined,
              });
              const guidance = buildMcpConnectionGuidance(rec, agent, [rec]);
              const serialized = JSON.stringify(guidance);

              assert.equal(guidance.scope.kind, "library");
              assert.equal(guidance.scope.established, true);
              const expectedConfigured = !hasRefused && approvalStatus === "allowed" && effectiveActive;
              assert.equal(guidance.configState.configured, expectedConfigured);
              for (const label of [guidance.configState.label, mcpStatusLabel(rec), mcpStateBadgeText(rec)]) {
                assert.equal(label === "Needs approval", !hasRefused && approvalStatus === "needs-yes", `${approvalStatus} is called ${label}`);
              }
              assert.doesNotMatch(guidance.configState.label, /\b(ready|connected)\b/i);
              assert.doesNotMatch(guidance.configState.detail, /\b(?:is|are) ready\b/i);
              assert.deepEqual(guidance.helpTopics.map((t) => t.id), ["absent", "auth-required", "other-failure", "connected"]);
              assert.equal(serialized.includes(SECRET_SENTINEL), false);
              if (agent === "claude" || agent === "codex") {
                assert.equal(guidance.supported, true);
                assert.equal(guidance.cliListNote !== null, true);
              } else {
                assert.equal(guidance.supported, false);
                assert.equal(guidance.cliListNote, null);
                assert.doesNotMatch(serialized, /\/mcp|claude mcp|codex mcp/i);
              }
            }
          }
        }
      }
    }
  }

  assert.equal(installedCases, 4160);
  assert.equal(libraryCases, 1920);
});

test("distinct transport guidance for every agent and deterministic same-name source ordering", () => {
  for (const agent of ALL_HARNESSES) {
    const texts = ALL_TRANSPORTS.map((transport) => resolveTransportGuidance(transport, agent).guidance);
    assert.equal(new Set(texts).size, ALL_TRANSPORTS.length, `expected distinct transport guidance for ${agent}`);
    for (const text of texts) assert.ok(text.length > 20);
  }

  const claudeJson = makeRecord({ id: "claude-json:mcp:Shared", name: "Shared", relativePath: ".claude.json", harnesses: ["claude"] });
  const claudeSettings = makeRecord({ id: "claude-settings:mcp:shared", name: "shared", relativePath: "settings.json", harnesses: ["claude"] });
  const codexToml = makeRecord({ id: "codex:mcp:SHARED", name: "SHARED", relativePath: "config.toml", harnesses: ["codex"] });
  const unrelated = makeRecord({ id: "grok:mcp:other", name: "other", relativePath: "config.toml", harnesses: ["grok"] });

  const forward = buildMcpConnectionGuidance(claudeJson, "claude", [claudeJson, claudeSettings, codexToml, unrelated]);
  const reversed = buildMcpConnectionGuidance(claudeJson, "claude", [unrelated, codexToml, claudeSettings, claudeJson]);

  assert.deepEqual(forward.sameNameSources, reversed.sameNameSources);
  assert.deepEqual(
    forward.sameNameSources.map((item) => [item.id, item.scopeLabel]),
    [
      ["codex:mcp:SHARED", "User scope (~/.codex/config.toml)"],
      ["claude-settings:mcp:shared", "Scope not established (settings.json)"],
    ],
  );
  assert.deepEqual(buildMcpConnectionGuidance(claudeJson, "claude").sameNameSources, []);
});
