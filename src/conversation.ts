// Ask: a private conversation that remembers. Each question is one request shown whole before it leaves, and the
// conversation so far is part of that request, so what the AI sees is exactly what the person read. Conversations are
// kept until deletion; Forget only leaves the history out of later requests. Keeping an answer has no effect on the
// library. The library may be shared, so transcripts use this account's verified private files instead.
import { createHash, randomUUID } from "node:crypto";
import { studioOwnership } from "./import-draft.ts";
import type { PrivateFiles } from "./accounts.ts";
import { AMBIGUOUS_PATH, ambiguousPathIn, assertNoCredential, filesText, safePathLabel, shareSkillFiles, visible, withoutLocalPaths } from "./draft-requests.ts";
import { renderPrompt, type PromptCopies } from "./prompts.ts";
import { parseReplyText } from "./replies.ts";
import type { ChangeSet } from "./plugins.ts";
import { PackdeckError } from "./store.ts";
import type { HarnessId } from "./types.ts";

export const CONVERSATION_LIMITS = { messageChars: 4000, keptMessages: 20, answerChars: 8000, replyBytes: 64 * 1024, libraryNames: 200, conversations: 100 };

export interface ConversationMessage {
  role: "you" | "ai";
  at: number;
  text: string;
  // For an AI answer: the request it answered and the route that carried it.
  request?: { sha256: string; promptVersion: number };
  route?: string;
  suggestions?: ConverseSuggestion[];
  // For an Ask Packdeck answer: the reply exactly as it arrived, and the change set it held, if any.
  reply?: string;
  plan?: PlanRecord;
}

// A change set an answer held. checked is what the plugin list's check said when the reply arrived; Apply checks the
// set again against what the person was shown. history names the History entry Apply made, for Undo.
export interface PlanRecord {
  set: ChangeSet;
  checked: { ok: boolean; steps: string[]; refusals: Array<{ n: number; text: string }>; note?: string; touchesSettings: boolean };
  decision?: "applied" | "discarded" | "undone" | "unconfirmed";
  history?: string;
}

export type ConverseTarget = { id: string; name: string; key: string; harness: HarnessId; location?: string };
export type ConverseSuggestion = ConverseTarget & { decision?: "switch-off" | "keep" | "unconfirmed" };
type ConverseAnswer = { text: string; suggestions: ConverseSuggestion[] };

export interface Conversation {
  v: 1;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  // How many of the first messages the person told it to forget: they stay on screen but leave every later request.
  leftOut?: number;
  // "plan" for a conversation Ask Packdeck started; Ask's own conversations have no kind. Each keeps to its own panel.
  kind?: "plan";
  messages: ConversationMessage[];
}

export interface ConverseRequest {
  kind: "converse";
  prompt: { id: "converse"; version: number; text: string };
  sha256: string;
  bytes: number;
  conversation: string | null;
  // How many earlier messages the request carries, and how many skills are listed.
  history: number;
  dropped: number;
  library: number;
  shared: { path: string; bytes: number }[];
  omitted: { path: string; reason: string }[];
  targets: ConverseTarget[];
}

export type ConverseInput = { conversation: string | null; text: string; library: boolean; attachment?: string };

export class AskRequestChanged extends PackdeckError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, { ...options, code: "CONFLICT" });
    this.name = "AskRequestChanged";
  }
}

type Attachment = { directory: string; boundary: string; sourceRoot?: import("./import-draft.ts").StudioSource };
type LibraryLine = { line: string; target?: ConverseTarget };

const ID = /^[0-9a-f-]{36}$/;
const isTranscript = (name: string) => name.endsWith(".json") && ID.test(name.slice(0, -5));
const ROUTE_HEADER_BYTES = 256;
const ASK_ROUTES = ["claude-code", "codex", "grok"] as const;
type RouteTimes = Partial<Record<(typeof ASK_ROUTES)[number], number>>;

function fileName(id: string): string {
  if (!ID.test(id)) throw new PackdeckError("no such conversation", "NOT_FOUND");
  return `${id}.json`;
}

function parsed(text: string): Conversation | null {
  try {
    const { routeUses: _, ...conversation } = JSON.parse(text) as Conversation & { routeUses?: RouteTimes };
    return conversation;
  } catch { return null; }
}

export async function readConversation(files: PrivateFiles, id: string, signal?: AbortSignal): Promise<Conversation | null> {
  if (!ID.test(id)) return null;
  const [found] = await files.read([`${id}.json`], signal);
  return found ? parsed(found.text) : null;
}

async function allConversations(files: PrivateFiles, signal?: AbortSignal): Promise<Conversation[]> {
  return (await files.read(undefined, signal)).map(({ text }) => parsed(text)).filter((item): item is Conversation => item !== null);
}

export async function listConversations(files: PrivateFiles, signal?: AbortSignal): Promise<Array<Pick<Conversation, "id" | "title" | "createdAt" | "updatedAt" | "kind"> & { messages: number }>> {
  return (await allConversations(files, signal)).map(({ id, title, createdAt, updatedAt, kind, messages }) => ({ id, title, createdAt, updatedAt, ...(kind ? { kind } : {}), messages: messages.length })).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function conversationRouteUses(files: PrivateFiles): Promise<Array<{ route: string; at: number }>> {
  const latest: RouteTimes = {};
  for (const prefix of await files.readPrefixes(isTranscript, CONVERSATION_LIMITS.conversations, ROUTE_HEADER_BYTES)) {
    if (!prefix.startsWith('{"routeUses":') || !prefix.endsWith("\n")) continue;
    const header = prefix.trimEnd();
    if (!header.endsWith(",")) continue;
    let routes: RouteTimes;
    try { routes = JSON.parse(header.slice(0, -1) + "}").routeUses; } catch { continue; }
    for (const route of ASK_ROUTES) {
      const at = routes?.[route];
      if (at !== undefined && Number.isSafeInteger(at)) latest[route] = Math.max(at, latest[route] ?? 0);
    }
  }
  return ASK_ROUTES.flatMap((route) => latest[route] === undefined ? [] : [{ route, at: latest[route] }]);
}

// Forget leaves the history so far out of every later request; the conversation stays until it is deleted.
export function forgetConversation(files: PrivateFiles, id: string): Promise<{ forgotten: boolean }> {
  return files.locked(undefined, async () => {
    const found = await readConversation(files, id);
    if (!found) throw new PackdeckError("no such conversation", "NOT_FOUND");
    await saveConversation(files, { ...found, leftOut: found.messages.length });
    return { forgotten: true };
  });
}

// Delete removes the conversation and everything in it.
export function deleteConversation(files: PrivateFiles, id: string): Promise<{ deleted: boolean }> {
  const name = fileName(id);
  return files.locked(undefined, async () => {
    await files.remove(name);
    return { deleted: true };
  });
}

export function saveConversation(files: PrivateFiles, conversation: Conversation, signal?: AbortSignal): Promise<void> {
  const routeUses: RouteTimes = {};
  for (const route of ASK_ROUTES) {
    for (const message of conversation.messages) {
      if (message.role === "ai" && message.route === route) routeUses[route] = Math.max(routeUses[route] ?? 0, message.at);
    }
  }
  // Put bounded routing metadata and its transcript in the same atomic write, so Delete removes both together.
  const header = `{"routeUses":${JSON.stringify(routeUses)},`.padEnd(ROUTE_HEADER_BYTES - 1);
  const { v, id, title, createdAt, updatedAt, leftOut, kind, messages } = conversation;
  return files.write(fileName(id), `${header}\n${JSON.stringify({ v, id, title, createdAt, updatedAt, leftOut, kind, messages }).slice(1)}`, signal);
}

// What leaves: the person's words and the kept messages, with local paths replaced and a credential refusing the
// request, and a list of their skills (name, tags, short description) unless they switched it off.
export async function converseRequest(files: PrivateFiles, home: string, id: string | null, text: string, libraryNames: LibraryLine[] | null, attachment: Attachment | undefined, pause: () => Promise<void>, signal?: AbortSignal, copies: PromptCopies = {}): Promise<ConverseRequest> {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("write your question first", "INVALID_USAGE");
  if (text.length > CONVERSATION_LIMITS.messageChars) throw new PackdeckError(`a message is at most ${CONVERSATION_LIMITS.messageChars} characters`, "INVALID_USAGE");
  // A new conversation reads nothing, yet unsafe storage is refused before its request is shown or sent.
  if (id === null) await files.read([], signal);
  const kept = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !kept) throw new AskRequestChanged("no such conversation; open another conversation or start a new one");
  if (kept?.kind === "plan") throw new AskRequestChanged("this conversation belongs to Ask Packdeck; open it there or start a new one");
  const available = kept ? kept.messages.slice(kept.leftOut ?? 0) : [];
  const earlier = available.slice(-CONVERSATION_LIMITS.keptMessages);
  const clean = (value: string) => {
    if (ambiguousPathIn(value)) throw new PackdeckError(`the question or its history ${AMBIGUOUS_PATH}`, "REFUSED");
    return withoutLocalPaths(value, home);
  };
  const history = earlier.map((message) => `${message.role === "you" ? "Person" : "Assistant"}: ${clean(message.text)}`).join("\n");
  const rows = (libraryNames ?? []).slice(0, CONVERSATION_LIMITS.libraryNames);
  const names = [...new Set(rows.map(({ line, target }) => `${clean(line)}${target ? ` [can switch off: ${target.id}]` : ""}`))].sort();
  let shared: Awaited<ReturnType<typeof shareSkillFiles>>["shared"] = [], omitted: Awaited<ReturnType<typeof shareSkillFiles>>["omitted"] = [];
  if (attachment) {
    try {
      const owner = studioOwnership(attachment.directory, attachment.boundary, attachment.sourceRoot);
      ({ shared, omitted } = await shareSkillFiles(attachment.directory, attachment.boundary, pause, owner));
      owner.verify();
    }
    catch (error) {
      await pause();
      if (error instanceof PackdeckError) throw new AskRequestChanged(error.message);
      throw error;
    }
  }
  const label = (file: string) => safePathLabel(home, file, attachment ? [attachment.directory, attachment.boundary] : []);
  const attachments = filesText(shared.map((file) => ({ path: label(file.path), text: withoutLocalPaths(file.text, home, attachment ? [attachment.directory, attachment.boundary] : []) }))).replace(/\b(BEGIN|END) DATA\b/g, "$1\\u0020DATA");
  const rendered = renderPrompt("converse", {
    history: history || "(no earlier messages)",
    message: clean(text.trim()),
    library: libraryNames === null ? "" : `Skills the person shared, one per line as name [tags]: description\n${names.join("\n") || "(none)"}`,
    attachment: shared.length ? `Files from the skill the person attached (JSON):\n${attachments}` : "",
  }, copies);
  const body = visible(rendered.text);
  assertNoCredential(body, "the request");
  return {
    kind: "converse",
    prompt: { id: "converse", version: rendered.version, text: body },
    sha256: createHash("sha256").update(body, "utf8").digest("hex"),
    bytes: Buffer.byteLength(body, "utf8"),
    conversation: id,
    history: earlier.length,
    dropped: available.length - earlier.length,
    library: names.length,
    shared: shared.map((file) => ({ path: label(file.path), bytes: Buffer.byteLength(file.text) })),
    omitted: omitted.map((item) => ({ ...item, path: label(item.path) })),
    targets: rows.flatMap(({ target }) => target ? [target] : []),
  };
}

export function parseConverseReply(raw: unknown, targets: ConverseTarget[]): ConverseAnswer {
  const value = parseReplyText(typeof raw === "string" || Buffer.isBuffer(raw) ? raw : JSON.stringify(raw) ?? "", CONVERSATION_LIMITS.replyBytes) as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => key !== "answer" && key !== "suggestions") || typeof value.answer !== "string") throw new PackdeckError('invalid reply: it must be one object with only "answer" and optional "suggestions"', "INVALID_USAGE");
  const text = value.answer.trim();
  if (!text || text.length > CONVERSATION_LIMITS.answerChars) throw new PackdeckError(`invalid reply: the answer must be 1 to ${CONVERSATION_LIMITS.answerChars} characters`, "INVALID_USAGE");
  const items = value.suggestions === undefined ? [] : value.suggestions;
  if (!Array.isArray(items) || items.length > 3) throw new PackdeckError("invalid reply: suggestions must be a list of at most three actions", "INVALID_USAGE");
  const suggestions: ConverseSuggestion[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 2 || item.action !== "switch-off" || typeof item.skill !== "string") throw new PackdeckError("invalid reply: each suggestion must name one skill to switch off", "INVALID_USAGE");
    const target = targets.find((entry) => entry.id === item.skill);
    if (!target) throw new PackdeckError("invalid reply: the suggested skill was not in the request as a switch-off target", "INVALID_USAGE");
    if (suggestions.some((entry) => entry.id === target.id)) throw new PackdeckError("invalid reply: suggestions repeat a target", "INVALID_USAGE");
    suggestions.push(target);
  }
  return { text, suggestions };
}

export async function requireConversationSpace(files: PrivateFiles, signal?: AbortSignal): Promise<void> {
  if (await files.count(isTranscript, CONVERSATION_LIMITS.conversations, signal) >= CONVERSATION_LIMITS.conversations) throw new PackdeckError(`keep at most ${CONVERSATION_LIMITS.conversations} conversations; delete one first`, "REFUSED");
}

// Keeps the question and its answer together, in one write, creating the conversation on its first answer.
// The caller holds the lock, so the check of the shown request and this change are one step.
export async function keepExchange(files: PrivateFiles, id: string | null, question: string, answer: ConverseAnswer, sent: { sha256: string; promptVersion: number; route?: string }, signal?: AbortSignal): Promise<Conversation> {
  const now = Date.now();
  let found = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !found) throw new PackdeckError("no such conversation");
  if (found?.kind === "plan") throw new PackdeckError("this conversation belongs to Ask Packdeck", "REFUSED");
  if (!found) {
    await requireConversationSpace(files, signal);
    found = { v: 1, id: randomUUID(), title: question.trim().split(/\r?\n/)[0].slice(0, 80), createdAt: now, updatedAt: now, messages: [] };
  }
  const messages = [...found.messages, { role: "you" as const, at: now, text: question.trim() }, { role: "ai" as const, at: now, text: answer.text, request: { sha256: sent.sha256, promptVersion: sent.promptVersion }, ...(sent.route ? { route: sent.route } : {}), ...(answer.suggestions.length ? { suggestions: answer.suggestions } : {}) }];
  const next: Conversation = { ...found, updatedAt: now, messages };
  await saveConversation(files, next, signal);
  return next;
}

export async function decideSuggestion<T>(files: PrivateFiles, input: { conversation: string; message: number; suggestion: string; decision?: unknown }, prepare: (target: ConverseTarget) => () => T): Promise<{ conversation: Conversation; applied?: T; warning?: string }> {
  const { decision } = input;
  if (decision !== "switch-off" && decision !== "keep") throw new PackdeckError("choose whether to switch off the skill", "INVALID_USAGE");
  const found = await readConversation(files, input.conversation);
  const message = Number.isSafeInteger(input.message) && input.message >= 0 ? found?.messages[input.message] : undefined;
  const target = message?.role === "ai" ? message.suggestions?.find((s) => s.id === input.suggestion && !s.decision) : undefined;
  if (!found || !message || !target) throw new PackdeckError("no such suggestion, or you already chose what to do", "NOT_FOUND");
  const record = (choice: NonNullable<ConverseSuggestion["decision"]>): Conversation => ({ ...found, messages: found.messages.map((m) => m === message ? { ...m, suggestions: m.suggestions?.map((s) => s === target ? { ...s, decision: choice } : s) } : m) });
  const conversation = record(decision);
  if (decision === "keep") {
    await saveConversation(files, conversation);
    return { conversation };
  }
  const apply = prepare(target);
  // The settings file and transcript cannot commit together. Record the choice before changing settings so an
  // interrupted or unrecorded outcome never puts the same action back on the screen as a new choice.
  const started = record("unconfirmed");
  await saveConversation(files, started);
  let applied: T;
  try {
    applied = apply();
  } catch (error) {
    return { conversation: started, warning: `Packdeck could not confirm the switch. Check the skill in Skills. ${error instanceof Error ? error.message : String(error)}` };
  }
  try {
    await saveConversation(files, conversation);
    return { conversation, applied };
  } catch {
    return { conversation, applied, warning: "Packdeck switched the skill off but could not record the result in this conversation." };
  }
}
