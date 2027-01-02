import fs from "node:fs";
import path from "node:path";
import { DRAFT_LIFETIME_MS, runningAlive } from "./draft-lifecycle.ts";
import { packShortName } from "./draft-title.ts";
import { PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";

// A thread keeps what a draft showed and was given in the desktop app: each request as shown and each pasted reply.
// The person chose to keep threads until they delete them, so a thread outlives its draft, which still expires a
// day after staging; an expired draft's thread stays readable.
export type ThreadKind = "build" | "import" | "mix";

export type ThreadMessage =
  // ask is what the request was made with, so a Send can render it again for its sha256; sendable names the agents
  // a Send may take it to. A request kept before Send existed has neither and is copied only.
  | { role: "request"; at: number; kind: string; prompt: { id: string; version: number }; sha256: string; revision?: string; bytes: number; text: string; sendSystem?: { version: number; text: string }; sendAgent?: { version: number; text: string }; sendNote?: { version: number; text: string }; sendAgentNote?: { version: number; text: string }; shared: { path: string; bytes: number }[]; omitted: { path: string; reason: string }[]; ask?: RequestAsk; sendable?: string[] }
  // thinking is what the route sent of the AI's own reasoning while it wrote the reply. partial marks text a stopped
  // Send had written, which was never checked.
  | { role: "reply"; at: number; kind: "reply" | "security" | "compatibility"; text: string; accepted: boolean; error?: string; thinking?: string; partial?: true }
  // route is set on the event that notes a Send whose reply was checked: the route it went through.
  | { role: "event"; at: number; text: string; route?: string };

export interface RequestAsk {
  text?: string;
  fix?: boolean;
  revise?: boolean;
  review?: "security" | "compatibility";
}

export interface Thread {
  v: 1;
  id: string;
  kind: ThreadKind;
  title: string;
  createdAt: number;
  updatedAt: number;
  closed?: { how: "saved" | "cancelled" | "failed"; at: number; text: string };
  messages: ThreadMessage[];
}

export interface DraftSummary {
  id: string;
  kind: ThreadKind;
  title: string;
  // staging and cancelling while an import runs; waiting until a reply is checked; ready or blocked once it is;
  // saved, cancelled, failed and expired once the draft is gone.
  status: "staging" | "cancelling" | "failed" | "waiting" | "ready" | "blocked" | "saved" | "cancelled" | "expired";
  route: string;
  // When the draft's last Send replied, or null when none did.
  sentAt: number | null;
  routeUses: RouteUse[];
  expires: number | null;
  createdAt: number;
  updatedAt: number;
  blockers: number;
  warnings: number;
  thread: boolean;
}

type RouteUse = { route: string; at: number };

function latestByRoute(uses: Iterable<RouteUse>): RouteUse[] {
  const latest = new Map<string, number>();
  for (const { route, at } of uses) if (at > (latest.get(route) ?? -Infinity)) latest.set(route, at);
  return [...latest].map(([route, at]) => ({ route, at }));
}

const ID = /^[0-9a-f-]{36}$/;

function threadFile(home: string, id: string): string {
  if (!ID.test(id)) throw new PackdeckError("invalid draft id");
  return path.join(home, "threads", `${id}.json`);
}

export function readThread(home: string, id: string): Thread | null {
  try {
    const thread = JSON.parse(fs.readFileSync(threadFile(home, id), "utf8")) as Thread;
    return thread.v === 1 && thread.id === id ? thread : null;
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    return null;
  }
}

function save(home: string, thread: Thread): Thread {
  fs.mkdirSync(path.join(home, "threads"), { recursive: true });
  atomicWrite(threadFile(home, thread.id), JSON.stringify(thread));
  return thread;
}

export function createThread(home: string, id: string, kind: ThreadKind, title: string): Thread {
  const now = Date.now();
  return save(home, { v: 1, id, kind, title: title.slice(0, 200), createdAt: now, updatedAt: now, messages: [] });
}

export function renameThread(home: string, id: string, title: string): void {
  const thread = readThread(home, id);
  if (!thread || !title.trim()) return;
  thread.title = title.trim().slice(0, 200);
  thread.updatedAt = Date.now();
  save(home, thread);
}

// A draft staged from the packdeck command has no thread until the app first acts on it; this starts one then, named
// as the list names that draft, so the steps the app takes on it are kept like any other.
export function ensureThread(home: string, id: string): void {
  if (readThread(home, id)) return;
  const draft = draftSummary(home, id);
  if (draft) createThread(home, id, draft.kind, draft.title);
}

// Adds to a thread when there is one. A request shown again unchanged is kept once.
type NewMessage = ThreadMessage extends infer M ? (M extends ThreadMessage ? Omit<M, "at"> : never) : never;
export function addMessage(home: string, id: string, message: NewMessage): void {
  const thread = readThread(home, id);
  if (!thread) return;
  const last = [...thread.messages].reverse().find((item) => item.role === "request");
  if (message.role === "request" && last?.role === "request" && last.sha256 === message.sha256 && last.revision === (message as { revision?: string }).revision && thread.messages.at(-1) === last) return;
  thread.messages.push({ ...message, at: Date.now() } as ThreadMessage);
  thread.updatedAt = Date.now();
  save(home, thread);
}

export function closeThread(home: string, id: string, how: "saved" | "cancelled" | "failed", text: string): void {
  const thread = readThread(home, id);
  if (!thread || thread.closed) return;
  const at = Date.now();
  thread.closed = { how, at, text };
  thread.messages.push({ role: "event", at, text });
  thread.updatedAt = at;
  save(home, thread);
}

export function deleteThread(home: string, id: string): void {
  fs.rmSync(threadFile(home, id), { force: true });
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

// Reads one draft folder or file as the list shows it, without changing it: an expired or dead draft is listed as
// such and left for the engine's own cleanup.
function draftSummary(home: string, id: string): Omit<DraftSummary, "thread"> | null {
  const folder = path.join(home, "drafts", id);
  const file = path.join(home, "drafts", `${id}.json`);
  const base = { id, route: "Copy and paste", sentAt: null, routeUses: [] as RouteUse[], blockers: 0, warnings: 0 };
  if (fs.existsSync(path.join(folder, "running"))) {
    const stat = fs.statSync(folder);
    const status = !runningAlive(folder) ? "failed" : fs.existsSync(path.join(folder, "cancel")) ? "cancelling" : "staging";
    return { ...base, kind: "import", title: "Staging", status, expires: null, createdAt: stat.birthtimeMs || stat.mtimeMs, updatedAt: stat.mtimeMs };
  }
  const where = fs.existsSync(path.join(folder, "draft.json")) ? path.join(folder, "draft.json") : fs.existsSync(file) ? file : null;
  if (!where) return null;
  let draft: Record<string, any>;
  try { draft = JSON.parse(fs.readFileSync(where, "utf8")); } catch { return null; }
  const stat = fs.statSync(where);
  const kind: ThreadKind = draft.kind === "build" ? "build" : draft.kind === "mix" ? "mix" : "import";
  const checks = kind === "build" ? draft.preview?.checks : draft.checks;
  const waiting = kind === "build" ? !draft.preview : kind === "mix" ? !draft.selection : false;
  const expired = typeof draft.expires === "number" && Date.now() > draft.expires;
  const sends = Array.isArray(draft.sends) ? draft.sends : [];
  const title = kind === "build"
    ? firstLine(String(draft.request ?? ""))
    : kind === "mix"
      ? `Mix: ${String(draft.name ?? "")}`
      : packShortName(typeof draft.packId === "string" ? draft.packId : null, String(draft.source ?? ""));
  return {
    ...base,
    kind,
    title,
    route: typeof sends.at(-1)?.route === "string" ? sends.at(-1).route : base.route,
    sentAt: typeof sends.at(-1)?.sentAt === "number" ? sends.at(-1).sentAt : null,
    routeUses: latestByRoute(sends.flatMap((send) => typeof send?.route === "string" && Number.isFinite(send.sentAt) ? [{ route: send.route, at: send.sentAt }] : [])),
    status: expired ? "expired" : waiting ? "waiting" : checks?.blocked ? "blocked" : "ready",
    expires: typeof draft.expires === "number" ? draft.expires : null,
    createdAt: typeof draft.expires === "number" ? draft.expires - DRAFT_LIFETIME_MS : stat.mtimeMs,
    updatedAt: stat.mtimeMs,
    blockers: typeof checks?.blockers === "number" ? checks.blockers : 0,
    warnings: typeof checks?.warnings === "number" ? checks.warnings : 0,
  };
}

function threadSends(thread: Thread | null): RouteUse[] {
  return thread?.messages.flatMap((m) => m.role === "event" && m.route ? [{ route: m.route, at: m.at }] : []) ?? [];
}

// Every draft on disk, whichever route staged it, beside every kept thread, newest first.
export function listDrafts(home: string): DraftSummary[] {
  const ids = new Set<string>();
  for (const folder of ["drafts", "threads"]) {
    let entries: string[] = [];
    try { entries = fs.readdirSync(path.join(home, folder)); } catch { /* none yet */ }
    for (const entry of entries) {
      const id = entry.replace(/\.json$/, "");
      if (ID.test(id)) ids.add(id);
    }
  }
  const list: DraftSummary[] = [];
  for (const id of ids) {
    const thread = readThread(home, id);
    const draft = draftSummary(home, id);
    if (!draft && !thread) continue;
    const events = threadSends(thread);
    if (draft) {
      list.push({ ...draft, routeUses: latestByRoute([...draft.routeUses, ...events]), title: thread?.title || draft.title, createdAt: thread?.createdAt ?? draft.createdAt, updatedAt: Math.max(draft.updatedAt, thread?.updatedAt ?? 0), thread: thread !== null });
      continue;
    }
    const sent = events.at(-1);
    list.push({ id, kind: thread!.kind, title: thread!.title, status: thread!.closed?.how ?? "expired", route: sent?.route ?? "Copy and paste", sentAt: sent?.at ?? null, routeUses: latestByRoute(events), expires: null, createdAt: thread!.createdAt, updatedAt: thread!.updatedAt, blockers: 0, warnings: 0, thread: true });
  }
  return list.sort((a, b) => b.updatedAt - a.updatedAt);
}
