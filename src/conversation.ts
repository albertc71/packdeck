// Ask: a private conversation that remembers. Each question is one request shown whole before it leaves, and the
// conversation so far is part of that request, so what the AI sees is exactly what the person read. Conversations are
// kept on this computer until the person deletes them (Forget only leaves the history so far out of later requests), and
// nothing in an answer is ever run. They are kept as this account's private files, never in the library, which may be
// shared: unsafe storage refuses every read, write and delete.
import { createHash, randomUUID } from "node:crypto";
import type { PrivateFiles } from "./accounts.ts";
import { assertNoCredential, filesText, safePathLabel, shareSkillFiles, visible, withoutLocalPaths } from "./draft-requests.ts";
import { renderPrompt } from "./prompts.ts";
import { parseReplyText } from "./replies.ts";
import { PackdeckError } from "./store.ts";

export const CONVERSATION_LIMITS = { messageChars: 4000, keptMessages: 20, answerChars: 8000, replyBytes: 64 * 1024, libraryNames: 200, conversations: 100 };

export interface ConversationMessage {
  role: "you" | "ai";
  at: number;
  text: string;
  // For an AI answer: the request it answered and the route that carried it.
  request?: { sha256: string; promptVersion: number };
  route?: string;
}

export interface Conversation {
  v: 1;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  // How many of the first messages the person told it to forget: they stay on screen but leave every later request.
  leftOut?: number;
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
  library: number;
  shared: { path: string; bytes: number }[];
  omitted: { path: string; reason: string }[];
}

export type ConverseInput = { conversation: string | null; text: string; library: boolean; attachment?: string };

type Attachment = { directory: string; boundary: string };

const ID = /^[0-9a-f-]{36}$/;

function fileName(id: string): string {
  if (!ID.test(id)) throw new PackdeckError("no such conversation");
  return `${id}.json`;
}

function parsed(text: string): Conversation | null {
  try { return JSON.parse(text) as Conversation; } catch { return null; }
}

export async function readConversation(files: PrivateFiles, id: string, signal?: AbortSignal): Promise<Conversation | null> {
  if (!ID.test(id)) return null;
  const [found] = await files.read([`${id}.json`], signal);
  return found ? parsed(found.text) : null;
}

export async function listConversations(files: PrivateFiles, signal?: AbortSignal): Promise<Array<Pick<Conversation, "id" | "title" | "createdAt" | "updatedAt"> & { messages: number }>> {
  return (await files.read(undefined, signal)).flatMap(({ text }) => {
    const found = parsed(text);
    return found ? [{ id: found.id, title: found.title, createdAt: found.createdAt, updatedAt: found.updatedAt, messages: found.messages.length }] : [];
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

// Forget leaves the history so far out of every later request; the conversation stays until it is deleted.
export function forgetConversation(files: PrivateFiles, id: string): Promise<{ forgotten: boolean }> {
  return files.locked(undefined, async () => {
    const found = await readConversation(files, id);
    if (!found) throw new PackdeckError("no such conversation");
    await write(files, { ...found, leftOut: found.messages.length });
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

function write(files: PrivateFiles, conversation: Conversation, signal?: AbortSignal): Promise<void> {
  return files.write(fileName(conversation.id), JSON.stringify(conversation), signal);
}

// What leaves: the person's words and the kept messages, with local paths replaced and a credential refusing the
// request, and a list of their skills (name, tags, short description) unless they switched it off.
export async function converseRequest(files: PrivateFiles, home: string, id: string | null, text: string, libraryNames: string[] | null, attachment: Attachment | undefined, signal?: AbortSignal): Promise<ConverseRequest> {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("write your question first");
  if (text.length > CONVERSATION_LIMITS.messageChars) throw new PackdeckError(`a message is at most ${CONVERSATION_LIMITS.messageChars} characters`);
  // A new conversation reads nothing, yet unsafe storage is refused before its request is shown or sent.
  if (id === null) await files.read([], signal);
  const kept = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !kept) throw new PackdeckError("no such conversation");
  const earlier = kept ? kept.messages.slice(kept.leftOut ?? 0).slice(-CONVERSATION_LIMITS.keptMessages) : [];
  const clean = (value: string) => withoutLocalPaths(value, home);
  const history = earlier.map((message) => `${message.role === "you" ? "Person" : "Assistant"}: ${clean(message.text)}`).join("\n");
  const names = libraryNames === null ? [] : [...new Set(libraryNames.map((row) => clean(row)))].sort().slice(0, CONVERSATION_LIMITS.libraryNames);
  const { shared, omitted } = attachment ? shareSkillFiles(attachment.directory, attachment.boundary, signal) : { shared: [], omitted: [] };
  const label = (file: string) => safePathLabel(home, file, attachment ? [attachment.directory, attachment.boundary] : []);
  const attachments = filesText(shared.map((file) => ({ path: label(file.path), text: withoutLocalPaths(file.text, home, attachment ? [attachment.directory, attachment.boundary] : []) }))).replace(/\b(BEGIN|END) DATA\b/g, "$1\\u0020DATA");
  const rendered = renderPrompt("converse", {
    history: history || "(no earlier messages)",
    message: clean(text.trim()),
    library: libraryNames === null ? "" : `Skills the person shared, one per line as name [tags]: description\n${names.join("\n") || "(none)"}`,
    attachment: shared.length ? `Files from the skill the person attached (JSON):\n${attachments}` : "",
  });
  const body = visible(rendered.text);
  assertNoCredential(body, "the request");
  return {
    kind: "converse",
    prompt: { id: "converse", version: rendered.version, text: body },
    sha256: createHash("sha256").update(body, "utf8").digest("hex"),
    bytes: Buffer.byteLength(body, "utf8"),
    conversation: id,
    history: earlier.length,
    library: names.length,
    shared: shared.map((file) => ({ path: label(file.path), bytes: Buffer.byteLength(file.text) })),
    omitted: omitted.map((item) => ({ ...item, path: label(item.path) })),
  };
}

export function parseConverseReply(raw: unknown): string {
  const value = parseReplyText(typeof raw === "string" || Buffer.isBuffer(raw) ? raw : JSON.stringify(raw) ?? "", CONVERSATION_LIMITS.replyBytes) as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1 || typeof value.answer !== "string") throw new PackdeckError('invalid reply: it must be one object with only "answer"');
  const answer = value.answer.trim();
  if (!answer || answer.length > CONVERSATION_LIMITS.answerChars) throw new PackdeckError(`invalid reply: the answer must be 1 to ${CONVERSATION_LIMITS.answerChars} characters`);
  return answer;
}

// Keeps the question and its answer together, in one write, creating the conversation on its first answer.
// The caller holds the lock, so the check of the shown request and this change are one step.
export async function keepExchange(files: PrivateFiles, id: string | null, question: string, answer: string, sent: { sha256: string; promptVersion: number; route?: string }, signal?: AbortSignal): Promise<Conversation> {
  const now = Date.now();
  let found = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !found) throw new PackdeckError("no such conversation");
  if (!found) {
    if ((await listConversations(files, signal)).length >= CONVERSATION_LIMITS.conversations) throw new PackdeckError(`keep at most ${CONVERSATION_LIMITS.conversations} conversations; delete one first`);
    found = { v: 1, id: randomUUID(), title: question.trim().split(/\r?\n/)[0].slice(0, 80), createdAt: now, updatedAt: now, messages: [] };
  }
  const messages = [...found.messages, { role: "you" as const, at: now, text: question.trim() }, { role: "ai" as const, at: now, text: answer, request: { sha256: sent.sha256, promptVersion: sent.promptVersion }, ...(sent.route ? { route: sent.route } : {}) }];
  const next: Conversation = { ...found, updatedAt: now, messages };
  await write(files, next, signal);
  return next;
}
