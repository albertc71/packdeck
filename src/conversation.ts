// Ask: a private conversation that remembers. Each question is one request shown whole before it leaves, and the
// conversation so far is part of that request, so what the AI sees is exactly what the person read. Conversations are
// kept on this computer until the person forgets them, and nothing in an answer is ever run.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { renderPrompt } from "./prompts.ts";
import { parseReplyText } from "./replies.ts";
import { PackdeckError } from "./store.ts";
import { atomicWrite } from "./transaction.ts";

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
  messages: ConversationMessage[];
}

export interface ConverseRequest {
  kind: "converse";
  prompt: { id: "converse"; version: number; text: string };
  sha256: string;
  bytes: number;
  conversation: string | null;
  // How many earlier messages the request carries, and how many names of skills.
  history: number;
  library: number;
}

const folder = (home: string) => path.join(home, "conversations");
const ID = /^[0-9a-f-]{36}$/;

function file(home: string, id: string): string {
  if (!ID.test(id)) throw new PackdeckError("no such conversation");
  return path.join(folder(home), `${id}.json`);
}

export function readConversation(home: string, id: string): Conversation | null {
  try { return JSON.parse(fs.readFileSync(file(home, id), "utf8")) as Conversation; } catch { return null; }
}

export function listConversations(home: string): Array<Pick<Conversation, "id" | "title" | "createdAt" | "updatedAt"> & { messages: number }> {
  let names: string[] = [];
  try { names = fs.readdirSync(folder(home)); } catch { return []; }
  return names.filter((name) => name.endsWith(".json")).flatMap((name) => {
    const found = readConversation(home, name.slice(0, -5));
    return found ? [{ id: found.id, title: found.title, createdAt: found.createdAt, updatedAt: found.updatedAt, messages: found.messages.length }] : [];
  }).sort((a, b) => b.updatedAt - a.updatedAt);
}

// Forget removes the conversation and everything in it.
export function forgetConversation(home: string, id: string): { forgotten: boolean } {
  fs.rmSync(file(home, id), { force: true });
  return { forgotten: true };
}

// What leaves: the person's words and the kept messages, with local paths replaced and a credential refusing the
// request, and the names of their skills only when they chose to share them.
export function converseRequest(home: string, id: string | null, text: string, libraryNames: string[] | null): ConverseRequest {
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("write your question first");
  if (text.length > CONVERSATION_LIMITS.messageChars) throw new PackdeckError(`a message is at most ${CONVERSATION_LIMITS.messageChars} characters`);
  const earlier = id === null ? [] : (readConversation(home, id) ?? (() => { throw new PackdeckError("no such conversation"); })()).messages.slice(-CONVERSATION_LIMITS.keptMessages);
  const clean = (value: string) => withoutLocalPaths(value, home);
  const history = earlier.map((message) => `${message.role === "you" ? "Person" : "Assistant"}: ${clean(message.text)}`).join("\n");
  const names = libraryNames === null ? [] : [...new Set(libraryNames.map((name) => clean(name).slice(0, 64)))].sort().slice(0, CONVERSATION_LIMITS.libraryNames);
  const rendered = renderPrompt("converse", {
    history: history || "(no earlier messages)",
    message: clean(text.trim()),
    library: libraryNames === null ? "" : `Skill names the person shared: ${names.join(", ") || "(none)"}`,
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
export function keepExchange(home: string, id: string | null, question: string, answer: string, sent: { sha256: string; promptVersion: number; route?: string }): Conversation {
  const now = Date.now();
  let found = id === null ? null : readConversation(home, id);
  if (id !== null && !found) throw new PackdeckError("no such conversation");
  if (!found) {
    if (listConversations(home).length >= CONVERSATION_LIMITS.conversations) throw new PackdeckError(`keep at most ${CONVERSATION_LIMITS.conversations} conversations; forget one first`);
    found = { v: 1, id: randomUUID(), title: question.trim().split(/\r?\n/)[0].slice(0, 80), createdAt: now, updatedAt: now, messages: [] };
  }
  const messages = [...found.messages, { role: "you" as const, at: now, text: question.trim() }, { role: "ai" as const, at: now, text: answer, request: { sha256: sent.sha256, promptVersion: sent.promptVersion }, ...(sent.route ? { route: sent.route } : {}) }];
  const next: Conversation = { ...found, updatedAt: now, messages };
  fs.mkdirSync(folder(home), { recursive: true });
  atomicWrite(file(home, next.id), JSON.stringify(next));
  return next;
}
