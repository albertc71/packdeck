import fs from "node:fs";
import path from "node:path";
import { releasePluginRecovery } from "./plugin-writes.ts";
import { atomicWrite } from "./transaction.ts";

// A person's yes to switch on one hook or tool server, bound to the hash of everything it runs from the pack. A yes
// for another hash does not count: a changed part asks again.
export interface Approval {
  id: string;
  packId: string;
  kind: "hook" | "server";
  config: string;
  key: string;
  hash: string;
  command: string;
  at: string;
}

function file(home: string): string {
  return path.join(home, "approvals.json");
}

export function loadApprovals(home: string): Approval[] {
  let text: string;
  try {
    text = fs.readFileSync(file(home), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(text) as { version?: number; approvals?: unknown };
  return Array.isArray(parsed.approvals) ? (parsed.approvals as Approval[]) : [];
}

export function saveApprovals(home: string, approvals: Approval[]): void {
  atomicWrite(file(home), JSON.stringify({ version: 1, approvals }, null, 2) + "\n");
  releasePluginRecovery(home, file(home));
}

export function approvedNow(approvals: Approval[], part: { id: string; hash: string; refused: string | null }): boolean {
  return part.refused === null && approvals.some((approval) => approval.id === part.id && approval.hash === part.hash);
}
