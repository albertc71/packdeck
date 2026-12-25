// Ask Packdeck: change the plugin list by talking. Each message is one change-plan request shown whole before it
// leaves; it lists each plugin's id, kind, state and one-line description and never a skill file. The reply is text
// plus at most one change set, which the plugin list's own check reads. Nothing in a reply runs: only the person's
// Apply on the set they were shown changes the list, and Undo takes it back through the list's History. Exchanges are
// kept in Ask's private conversations, marked as Ask Packdeck's own.
import { createHash, randomUUID } from "node:crypto";
import type { PrivateFiles } from "./accounts.ts";
import { AskRequestChanged, CONVERSATION_LIMITS, readConversation, requireConversationSpace, saveConversation, type Conversation, type ConversationMessage, type PlanRecord } from "./conversation.ts";
import { AMBIGUOUS_PATH, ambiguousPathIn, assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { nothingLeftSince, parseChangeSet, type Applied, type ChangeSet, type Checked, type Plugin } from "./plugins.ts";
import { renderPrompt, type PromptCopies } from "./prompts.ts";
import { parseReplyText } from "./replies.ts";
import { PackdeckError } from "./store.ts";

// Caps on what one request lists: at most this many plugins, each line cut to lineChars, so a long pack description
// or a large library cannot grow the request without bound.
export const CHANGE_PLAN_LIMITS = { plugins: 400, lineChars: 300 };

export interface ChangePlanRequest {
  kind: "change-plan";
  prompt: { id: "change-plan"; version: number; text: string };
  sha256: string;
  bytes: number;
  conversation: string | null;
  // How many earlier messages the request carries, how many the history limit left out, and how many plugins it lists.
  history: number;
  dropped: number;
  plugins: number;
  leftOut: number;
}

export type ChangePlanInput = { conversation: string | null; text: string };
export type ChangePlanAnswer = { text: string; set?: ChangeSet };

export function pluginLine(plugin: Plugin): string {
  const state = `${plugin.enabled ? "on" : "off"}${plugin.locked ? ", locked" : ""}`;
  const line = `${plugin.id} | ${plugin.kind} | ${state} | ${plugin.name}${plugin.detail ? `: ${plugin.detail}` : ""}`.replace(/\s+/g, " ").trim();
  const chars = [...line];
  return chars.length > CHANGE_PLAN_LIMITS.lineChars ? `${chars.slice(0, CHANGE_PLAN_LIMITS.lineChars - 1).join("")}…` : line;
}

const DECIDED: Record<NonNullable<PlanRecord["decision"]>, string> = { applied: "applied", discarded: "discarded", undone: "applied, then undone", unconfirmed: "Apply pressed; outcome not recorded" };

// An earlier answer's change set stays in the history as what became of it, so the next answer knows.
function historyLine(message: ConversationMessage): string {
  if (message.role === "you") return `Person: ${message.text}`;
  const plan = message.plan;
  if (!plan) return `Assistant: ${message.text}`;
  const outcome = !plan.checked.ok && !plan.decision ? "refused by Packdeck's check" : plan.decision ? DECIDED[plan.decision] : "not decided yet";
  return `Assistant: ${message.text}\n(Its change set${plan.set.title ? ` "${plan.set.title}"` : ""}: ${outcome}.)`;
}

export async function changePlanRequest(files: PrivateFiles, home: string, input: ChangePlanInput, plugins: Plugin[], signal?: AbortSignal, copies: PromptCopies = {}): Promise<ChangePlanRequest> {
  const { conversation: id, text } = input;
  if (typeof text !== "string" || !text.trim()) throw new PackdeckError("write your message first");
  if (text.length > CONVERSATION_LIMITS.messageChars) throw new PackdeckError(`a message is at most ${CONVERSATION_LIMITS.messageChars} characters`);
  // A new conversation reads nothing, yet unsafe storage is refused before its request is shown or sent.
  if (id === null) await files.read([], signal);
  const kept = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !kept) throw new AskRequestChanged("no such conversation; open another conversation or start a new one");
  if (kept && kept.kind !== "plan") throw new AskRequestChanged("this conversation belongs to Ask in AI Studio; open it there or start a new one");
  const available = kept ? kept.messages.slice(kept.leftOut ?? 0) : [];
  const earlier = available.slice(-CONVERSATION_LIMITS.keptMessages);
  const clean = (value: string) => {
    if (ambiguousPathIn(value)) throw new PackdeckError(`the message, its history or the plugin list ${AMBIGUOUS_PATH}`);
    return withoutLocalPaths(value, home);
  };
  const history = earlier.map((message) => clean(historyLine(message))).join("\n");
  const listed = plugins.slice(0, CHANGE_PLAN_LIMITS.plugins);
  const leftOut = plugins.length - listed.length;
  const lines = listed.map((plugin) => clean(pluginLine(plugin)));
  const rendered = renderPrompt("change-plan", {
    history: history || "(no earlier messages)",
    message: clean(text.trim()),
    plugins: `Plugin list, ${listed.length} plugins${leftOut ? ` (${leftOut} more not listed)` : ""}:\n${lines.join("\n") || "(none)"}`,
  }, copies);
  const body = visible(rendered.text);
  assertNoCredential(body, "the request");
  return {
    kind: "change-plan",
    prompt: { id: "change-plan", version: rendered.version, text: body },
    sha256: createHash("sha256").update(body, "utf8").digest("hex"),
    bytes: Buffer.byteLength(body, "utf8"),
    conversation: id,
    history: earlier.length,
    dropped: available.length - earlier.length,
    plugins: listed.length,
    leftOut,
  };
}

// JSON.parse keeps the last of two equal keys, so a reply naming "changeSet" twice would show one set and hide the
// other. This reads text JSON.parse already accepted and reports any object that repeats a key. It keeps its own stack
// of open objects and lists instead of recursing, so a deeply nested reply within the size limit cannot overflow it.
function repeatsKey(source: string): boolean {
  const open: Array<Set<string> | null> = [];
  let expectKey = false;
  for (let at = 0; at < source.length; at++) {
    const char = source[at];
    if (char === '"') {
      const start = at;
      for (at++; source[at] !== '"'; at += source[at] === "\\" ? 2 : 1);
      const keys = open.at(-1);
      if (expectKey && keys) {
        const key = JSON.parse(source.slice(start, at + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
      }
      expectKey = false;
    } else if (char === "{") {
      open.push(new Set());
      expectKey = true;
    } else if (char === "[") {
      open.push(null);
      expectKey = false;
    } else if (char === "}" || char === "]") {
      open.pop();
      expectKey = false;
    } else if (char === ",") expectKey = open.at(-1) instanceof Set;
    else if (char === ":") expectKey = false;
  }
  return false;
}

export function parseChangePlanReply(raw: unknown): ChangePlanAnswer {
  const text = typeof raw === "string" ? raw : Buffer.isBuffer(raw) ? raw : JSON.stringify(raw) ?? "";
  const value = parseReplyText(text, CONVERSATION_LIMITS.replyBytes) as Record<string, unknown>;
  const source = typeof text === "string" ? text : text.toString("utf8");
  if (repeatsKey(source.replace(/^\uFEFF/, ""))) throw new PackdeckError("invalid reply: an object names the same key twice, so it is not one clear answer with at most one change set");
  if (Object.keys(value).some((key) => key !== "answer" && key !== "changeSet")) throw new PackdeckError('invalid reply: it must be one object with only "answer" and an optional "changeSet"');
  if (typeof value.answer !== "string") throw new PackdeckError("invalid reply: the answer must be text");
  const answer = value.answer.trim();
  if (!answer || answer.length > CONVERSATION_LIMITS.answerChars) throw new PackdeckError(`invalid reply: the answer must be 1 to ${CONVERSATION_LIMITS.answerChars} characters`);
  if (value.changeSet === undefined || value.changeSet === null) return { text: answer };
  try {
    return { text: answer, set: parseChangeSet(value.changeSet) };
  } catch (error) {
    throw new PackdeckError(`invalid reply: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function checkedRecord(checked: Checked): PlanRecord["checked"] {
  return { ok: checked.ok, steps: checked.steps.map((step) => step.text), refusals: checked.refusals, ...(checked.note ? { note: checked.note } : {}), touchesSettings: checked.touchesSettings };
}

// Keeps the message and the answer together, in one write, creating the conversation on its first answer. The caller
// holds the lock, so the check of the shown request and this change are one step.
export async function keepPlanExchange(files: PrivateFiles, id: string | null, question: string, answer: ChangePlanAnswer, raw: string, checked: Checked | undefined, sent: { sha256: string; promptVersion: number; route?: string }, signal?: AbortSignal): Promise<Conversation> {
  const now = Date.now();
  let found = id === null ? null : await readConversation(files, id, signal);
  if (id !== null && !found) throw new PackdeckError("no such conversation");
  if (found && found.kind !== "plan") throw new PackdeckError("this conversation belongs to Ask in AI Studio");
  if (!found) {
    await requireConversationSpace(files, signal);
    found = { v: 1, id: randomUUID(), title: question.trim().split(/\r?\n/)[0].slice(0, 80), createdAt: now, updatedAt: now, kind: "plan", messages: [] };
  }
  const plan: PlanRecord | undefined = answer.set && checked ? { set: answer.set, checked: checkedRecord(checked) } : undefined;
  const reply: ConversationMessage = { role: "ai", at: now, text: answer.text, request: { sha256: sent.sha256, promptVersion: sent.promptVersion }, ...(sent.route ? { route: sent.route } : {}), reply: raw, ...(plan ? { plan } : {}) };
  const next: Conversation = { ...found, updatedAt: now, messages: [...found.messages, { role: "you", at: now, text: question.trim() }, reply] };
  await saveConversation(files, next, signal);
  return next;
}

function planMessage(found: Conversation | null, index: unknown): { message: ConversationMessage; plan: PlanRecord } | null {
  if (!found || found.kind !== "plan" || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return null;
  const message = found.messages[index];
  return message?.role === "ai" && message.plan ? { message, plan: message.plan } : null;
}

function withPlan(found: Conversation, message: ConversationMessage, plan: PlanRecord): Conversation {
  return { ...found, updatedAt: Date.now(), messages: found.messages.map((item) => item === message ? { ...item, plan } : item) };
}

export async function readPlan(files: PrivateFiles, conversation: string, index: unknown): Promise<PlanRecord> {
  const found = planMessage(await readConversation(files, conversation), index);
  if (!found) throw new PackdeckError("no such change set in this conversation");
  return found.plan;
}

// Discard records the choice and changes nothing. Apply records that it started before the list changes, so an
// interrupted or unrecorded outcome never puts the same set back on screen as a new choice; an Apply that stopped and
// left nothing of the set puts the choice back, so the person can read the set again and decide.
export async function decidePlan(files: PrivateFiles, home: string, input: { conversation: string; message: unknown; decision: unknown }, apply: (set: ChangeSet, watched: (run: () => Applied) => Applied) => Applied): Promise<{ conversation: Conversation; applied?: Applied; warning?: string }> {
  if (input.decision !== "apply" && input.decision !== "discard") throw new PackdeckError("choose Apply or Discard");
  const found = await readConversation(files, input.conversation);
  const target = planMessage(found, input.message);
  if (!found || !target) throw new PackdeckError("no such change set in this conversation");
  if (target.plan.decision) throw new PackdeckError("you already chose what to do with this change set");
  if (input.decision === "discard") {
    const conversation = withPlan(found, target.message, { ...target.plan, decision: "discarded" });
    await saveConversation(files, conversation);
    return { conversation };
  }
  // What is left is read while apply holds the write lock: before that nothing of this set has run, and after it another
  // program's set may be there.
  let nothingLeft = true;
  const watched = (run: () => Applied) => {
    const nothingLeftNow = nothingLeftSince(home);
    nothingLeft = false;
    try { return run(); }
    catch (error) {
      nothingLeft = nothingLeftNow();
      throw error;
    }
  };
  const started = withPlan(found, target.message, { ...target.plan, decision: "unconfirmed" });
  await saveConversation(files, started);
  let applied: Applied;
  try {
    applied = apply(target.plan.set, watched);
  } catch (error) {
    // A choice that could not be put back stays unconfirmed in the conversation, so the card is told the same.
    if (nothingLeft && await saveConversation(files, found).then(() => true, () => false)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { conversation: started, warning: `Packdeck could not confirm that the set was applied. Check Plugins and its History. ${message}` };
  }
  const conversation = withPlan(found, target.message, { ...target.plan, decision: "applied", history: applied.id });
  try {
    await saveConversation(files, conversation);
    return { conversation, applied };
  } catch {
    return { conversation: started, applied, warning: "Packdeck applied the set but could not record it in this conversation; Undo it from Plugins' History." };
  }
}

// Undo takes back the History entry this answer's Apply made, and only while it is still the newest.
export async function undoPlan<T>(files: PrivateFiles, input: { conversation: string; message: unknown }, undo: (history: string) => T): Promise<{ conversation: Conversation; undone: T; warning?: string }> {
  const found = await readConversation(files, input.conversation);
  const target = planMessage(found, input.message);
  if (!found || !target) throw new PackdeckError("no such change set in this conversation");
  if (target.plan.decision !== "applied" || !target.plan.history) throw new PackdeckError("only an applied change set can be undone");
  const undone = undo(target.plan.history);
  const conversation = withPlan(found, target.message, { ...target.plan, decision: "undone" });
  try {
    await saveConversation(files, conversation);
    return { conversation, undone };
  } catch {
    return { conversation: found, undone, warning: "Packdeck undid the set but could not record it in this conversation." };
  }
}
