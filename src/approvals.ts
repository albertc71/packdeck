import path from "node:path";
import { releasePluginRecovery } from "./plugin-writes.ts";
import { FIX_OR_PUT_BACK, isListOf, isObject, isText, missingOr, parseSaved, readSaved, readText } from "./store.ts";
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

export const APPROVALS_FILE = "approvals.json";

function file(home: string): string {
  return path.join(home, APPROVALS_FILE);
}

interface Ledger {
  approvals: Approval[];
}

// The id, the pack and the hash are what a yes is matched by; a field that only describes it may be missing. null is
// damaged here: no version saves it, and nothing says which yeses it replaced.
export function isLedger(value: unknown): value is Ledger {
  return isObject(value) && isListOf((item) => isObject(item) && [item.id, item.packId, item.hash].every(isText)
    && [item.kind, item.config, item.key, item.command, item.at].every(missingOr(isText)))(value.approvals);
}

export function loadApprovals(home: string): Approval[] {
  return parseSaved(APPROVALS_FILE, readText(file(home)), isLedger, "a list of approvals", FIX_OR_PUT_BACK)?.approvals ?? [];
}

export interface ApprovalsRead {
  approvals: Approval[];
  error?: string;
}

export function readApprovals(home: string): ApprovalsRead {
  const { value: approvals, ...rest } = readSaved(APPROVALS_FILE, () => loadApprovals(home), [], FIX_OR_PUT_BACK);
  return { approvals, ...rest };
}

// withdraw names the yeses this write takes back: by default those the ledger holds now and the new one lacks, and "all"
// for Restore. It is recorded with any pending plugin recovery before the ledger changes. Restore goes on without a ledger
// it cannot read, which stays as it is with its yeses, and returns why; recorded says that an interrupted write holds the
// withdrawal, and takes the yeses out once the ledger reads again.
export function saveApprovals(home: string, approvals: Approval[], withdraw?: "all"): { error: string; recorded: boolean } | undefined {
  const { approvals: before, error } = withdraw === "all" ? readApprovals(home) : { approvals: loadApprovals(home) };
  const gone = withdraw ?? before.filter((old) => !approvals.some((item) => item.id === old.id)).map((old) => old.id);
  const recorded = (gone === "all" || gone.length > 0) && releasePluginRecovery(home, file(home), gone);
  if (error !== undefined) return { error, recorded };
  atomicWrite(file(home), JSON.stringify({ version: 1, approvals }, null, 2) + "\n");
}

export function approvedNow(approvals: Approval[], part: { id: string; hash: string; refused: string | null }): boolean {
  return part.refused === null && approvals.some((approval) => approval.id === part.id && approval.hash === part.hash);
}
