// The shape of the list Restore gives before it runs. The app's window reads this too, so it imports nothing.

export const RESTORE_GROUPS = {
  profile: "Profiles turned off",
  folder: "Folders and files put back",
  switch: "Skill switches released",
  removed: "Settings and plugins removed",
  returned: "Settings entries put back",
  part: "Hooks and tool servers removed",
  permission: "Permissions taken back",
  kept: "Left as they are",
} as const;
export type RestoreGroup = keyof typeof RESTORE_GROUPS;

export type RestoreScope =
  | { kind: "all" }
  | { kind: "switched-off" }
  | { kind: "agent"; agent: string };

export type RestoreStatusLabel = "Reverts" | "Returns" | "Left alone";

export function restoreStatusLabel(group: RestoreGroup): RestoreStatusLabel {
  if (group === "kept") return "Left alone";
  if (group === "folder" || group === "returned") return "Returns";
  return "Reverts";
}

export interface RestoreUntouched {
  otherAgents: boolean;
  otherSettings: boolean;
  activeProfiles: string[];
  approvals: number;
  codeViews: boolean;
}

export interface RestoreChange {
  group: RestoreGroup;
  name: string;
  file?: string;
  // Why something is left as it is.
  reason?: string;
}

// sha256 names this exact scope and list, so a Restore held to it refuses to do anything else or run under another scope.
export interface RestorePlan {
  changes: RestoreChange[];
  sha256: string;
  scope?: RestoreScope;
  // Agents that currently have at least one change to restore.
  agents?: string[];
  untouched?: RestoreUntouched;
}

export function restoreScopeKey(scope: RestoreScope): string {
  if (scope.kind === "agent") return `agent:${scope.agent}`;
  return scope.kind;
}

export function parseRestoreScopeKey(key: string): RestoreScope {
  if (key === "switched-off") return { kind: "switched-off" };
  if (key.startsWith("agent:") && key.length > "agent:".length) return { kind: "agent", agent: key.slice("agent:".length) };
  return { kind: "all" };
}

function joinPlain(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

// One plain sentence naming what stays untouched for scoped Restores; empty for All agents or when nothing else is active.
export function restoreUntouchedSentence(plan: Pick<RestorePlan, "scope" | "untouched">): string {
  if (!plan.scope || plan.scope.kind === "all" || !plan.untouched) return "";
  const { otherAgents, otherSettings, activeProfiles, approvals, codeViews } = plan.untouched;
  const parts: string[] = [];
  if (otherAgents) parts.push("other agents");
  if (otherSettings) parts.push("other settings changes");
  if (activeProfiles.length === 1) parts.push(`your ${activeProfiles[0]} profile`);
  else if (activeProfiles.length === 2) parts.push(`your ${activeProfiles[0]} and ${activeProfiles[1]} profiles`);
  else if (activeProfiles.length > 2) parts.push(`your ${activeProfiles.length} active profiles`);
  if (approvals === 1) parts.push("1 approved hook or MCP server");
  else if (approvals > 1) parts.push(`${approvals} approved hooks or MCP servers`);
  if (codeViews) parts.push("local code view permissions");
  if (parts.length === 0) return "";
  const singular = parts.length === 1 && !otherAgents && !otherSettings && activeProfiles.length <= 1 && approvals <= 1 && !codeViews;
  const text = joinPlain(parts);
  return `${text[0].toUpperCase()}${text.slice(1)} ${singular ? "stays" : "stay"} untouched.`;
}
