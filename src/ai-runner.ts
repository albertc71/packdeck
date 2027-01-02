// One runner for every AI route, shaped like a session factory: a route names its backend, a backend takes
// one request spec and answers with reply text. Each Send is one call with no history. Antigravity's is a run of
// its own agent, which has tools; the other routes make a call with none.
// The Codex call follows Pi 1.5.0's api/openai-codex-responses.js (MIT) for its address, headers and body.
import { PackdeckError, StopNotConfirmed } from "./store.ts";
import type { AskPerson, OnText } from "./types.ts";
import { getPrompt } from "./prompts.ts";
import { isRoute, type Account, type AccountStore, type RouteId } from "./accounts.ts";
import { errorCode, freshAccount, PROVIDER_ENDPOINTS, readLimited, stopReason, type Endpoints } from "./sign-in.ts";
import { antigravityAllows, antigravitySend, type AgyProgram, type BuildFolder, type SendPurpose } from "./antigravity.ts";
import { CLAUDE_DEFAULT_MODEL, claudeState, sendWithClaude, type ClaudeProgram } from "./claude-code.ts";

export type AgentId = "codex" | "grok" | "claude" | "antigravity";
export const AGENTS: AgentId[] = ["codex", "grok", "claude", "antigravity"];

export function sendableAgents(purpose: SendPurpose): AgentId[] {
  return AGENTS.filter((agent) => agent !== "antigravity" || antigravityAllows(purpose));
}

// One default per route: each provider's current general model for one-shot text, at medium cost and speed.
export const DEFAULT_MODELS: Record<RouteId, string> = {
  codex: "gpt-6.1-terra",
  grok: "grok-4.7",
};

export const AGENT_LABELS: Record<AgentId, string> = { codex: "Codex", grok: "Grok Build", claude: "Claude Code", antigravity: "Antigravity" };
const SIGN_INS: Record<RouteId, string> = { codex: "ChatGPT, through the Codex program's sign-in", grok: "SuperGrok or X, through xAI's device code sign-in" };

// The largest reply any built-in prompt allows, with room for JSON escaping; the draft's own validate step
// applies the tighter cap of its prompt.
export const SEND_OUTPUT_BYTES = 1024 * 1024;
// Sent to xAI as max_output_tokens, which its Responses call honours; the byte cap above still applies.
const GROK_OUTPUT_TOKENS = 32_000;
export const SEND_TIMEOUT_MS = 10 * 60 * 1000;

export interface SendSpec {
  system: string;
  request: string;
  model?: string;
  maxOutputBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  // Called once the sign-in is fresh, just before the request goes out; throwing stops the Send there. The
  // refresh can wait on another process, so what was true when the Send started is checked again.
  beforeCall?: (signal: AbortSignal) => void | Promise<void>;
  // Starts the one call itself; a code route's approval is held while it does. A throw there sends nothing.
  dispatch?: <T>(start: () => T) => T;
  // Given each model a provider's stream names, the finished one or not, as it arrives; a throw stops the reply.
  checkModel?: (name: string) => void;
  // Called with each piece of the reply as the route receives it, in order, until the Send ends.
  onText?: OnText;
  // The next four are read only by the Antigravity route. Which built-in prompt the request was rendered from
  // and for which kind of draft: it refuses any it may not take.
  purpose?: SendPurpose;
  build?: BuildFolder;
  // The text added after the request, where the other routes use system.
  instruction?: string;
  onPermission?: AskPerson;
}

export type SendRoute = RouteId | "claude-code" | "antigravity";

export interface SendResult {
  route: SendRoute;
  model: string;
  text: string;
  usage: Record<string, number> | null;
}

export interface RouteState {
  agent: AgentId;
  label: string;
  route: "codex" | "grok" | "claude-code" | "antigravity";
  state: "ready" | "off" | "not set up";
  model: string | null;
  account: string | null;
  signIn: string | null;
  note: string;
}

export interface Backend {
  route: SendRoute;
  send(spec: SendSpec): Promise<SendResult>;
}

export interface RunnerOptions {
  // The Claude Code route does not depend on Packdeck's accounts folder.
  accounts: () => AccountStore | null;
  endpoints?: Endpoints;
  now?: () => number;
  // The installed Claude Code to run for a Send; without it the Claude Code route is off.
  claude?: ClaudeProgram | null;
  // The installed Antigravity program, looked up when asked; null when it is not installed.
  agy?: () => AgyProgram | null;
}

export function createRunner(options: RunnerOptions) {
  const endpoints = options.endpoints ?? PROVIDER_ENDPOINTS;
  // Listing never starts agy, so whether it is signed in shows only when a Send asks it.
  const antigravityRoute = (): RouteState => {
    const found = Boolean(options.agy?.());
    return {
      agent: "antigravity", label: AGENT_LABELS.antigravity, route: "antigravity", state: found ? "ready" : "off", model: null, account: null,
      signIn: "Your Google sign-in in the installed Antigravity program; Packdeck holds none",
      note: found ? "Send runs your agy once as its own agent, on its own sign-in and settings, and shows you its permission questions; build, fix and mix requests only" : "The Antigravity program (agy) was not found; install Antigravity to Send through it",
    };
  };
  return {
    // Asking the installed Claude Code takes a moment, so routes answer later; the signal ends that check.
    async routes(signal?: AbortSignal): Promise<RouteState[]> {
      const claude = await claudeState(options.claude, signal);
      return AGENTS.map((agent): RouteState => {
        if (agent === "antigravity") return antigravityRoute();
        if (agent === "claude") {
          return { agent, label: AGENT_LABELS[agent], route: "claude-code", state: claude.state, model: CLAUDE_DEFAULT_MODEL, account: claude.account, signIn: "Your Claude plan, through Claude Code's own sign-in", note: claude.note };
        }
        if (!isRoute(agent)) {
          return { agent, label: AGENT_LABELS[agent], route: "claude-code", state: "not set up", model: null, account: null, signIn: null, note: "Send through this agent is not set up yet; copy the request instead" };
        }
        let account: Account | null = null;
        let note = `No Packdeck sign-in; run packdeck account connect ${agent}`;
        try {
          const store = options.accounts();
          if (!store) note = "No Packdeck accounts folder";
          account = store?.read(agent) ?? null;
        } catch (error) {
          if (!(error instanceof PackdeckError)) throw error;
          note = error.message;
        }
        return {
          agent,
          label: AGENT_LABELS[agent],
          route: agent,
          state: account ? "ready" : "off",
          model: DEFAULT_MODELS[agent],
          account: account ? account.label ?? "connected" : null,
          signIn: SIGN_INS[agent],
          note: account ? "Send makes one call with no tools on this sign-in" : note,
        };
      });
    },
    // Refuse missing routes early, but verify the sign-in inside the Send's limits so Cancel can reach that check.
    backend(agent: string): Backend {
      if (!(AGENTS as string[]).includes(agent)) throw new PackdeckError(`--agent needs ${AGENTS.join(", ")}`, "INVALID_USAGE");
      if (agent === "antigravity") {
        const program = options.agy?.() ?? null;
        if (!program) throw new PackdeckError("the antigravity route is off: the installed Antigravity program (agy) was not found", "REFUSED");
        return {
          route: "antigravity",
          send: async (spec) => ({
            route: "antigravity",
            ...(await withLimits(spec, (signal) => antigravitySend({
              program, purpose: spec.purpose, request: spec.request, instruction: spec.instruction ?? getPrompt("send-agent").text, model: spec.model, build: spec.build, maxOutputBytes: spec.maxOutputBytes ?? SEND_OUTPUT_BYTES,
              signal, beforeCall: spec.beforeCall, onText: spec.onText, ask: spec.onPermission,
            }))),
          }),
        };
      }
      if (agent === "claude") {
        const program = options.claude;
        return {
          route: "claude-code",
          send: async (spec) => {
            // The route is checked inside the Send's limits, so its cancel and time limit reach the check too.
            const reply = await withLimits(spec, async (signal) => {
              const claude = await claudeState(program, signal, spec.dispatch);
              if (claude.state !== "ready") throw new PackdeckError(`the Claude Code route is off: ${claude.note}`, "REFUSED");
              await spec.beforeCall?.(signal);
              signal.throwIfAborted();
              return sendWithClaude(program!, { system: spec.system, request: spec.request, model: spec.model ?? CLAUDE_DEFAULT_MODEL, maxOutputBytes: spec.maxOutputBytes ?? SEND_OUTPUT_BYTES, signal, dispatch: spec.dispatch, onText: spec.onText });
            });
            return { route: "claude-code", ...reply };
          },
        };
      }
      if (!isRoute(agent)) throw new PackdeckError(`Send through ${AGENT_LABELS[agent as AgentId]} is not set up yet; copy the request instead`, "REFUSED");
      const store = options.accounts();
      if (!store || !store.hasAccountFile(agent)) throw new PackdeckError(`the ${agent} route is off: no Packdeck sign-in; run packdeck account connect ${agent}`, "REFUSED");
      return {
        route: agent,
        send: (spec) => callRoute(store, agent, spec, endpoints, options.now),
      };
    },
  };
}

export type Runner = ReturnType<typeof createRunner>;

// Runs one Send under its time limit and the caller's cancel; either one aborts the signal the work is given.
async function withLimits<T>(spec: SendSpec, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeoutMs = spec.timeoutMs ?? SEND_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new PackdeckError(`Send timed out after ${seconds(timeoutMs)}`)), timeoutMs);
  const forward = () => controller.abort(new PackdeckError("Send cancelled"));
  spec.signal?.addEventListener("abort", forward, { once: true });
  if (spec.signal?.aborted) forward();
  try {
    return await work(controller.signal);
  } catch (error) {
    // Whatever was waiting when the Send was stopped - the refresh lock, a token call, the reply, the claude
    // program - reports why the Send stopped, not its own words for an abort, unless the program may still run.
    if (controller.signal.aborted && !(error instanceof StopNotConfirmed)) throw stopReason(controller.signal, "Send cancelled");
    throw error;
  } finally {
    clearTimeout(timer);
    spec.signal?.removeEventListener("abort", forward);
    controller.abort();
  }
}

function callRoute(store: AccountStore, route: RouteId, spec: SendSpec, endpoints: Endpoints, now?: () => number): Promise<SendResult> {
  return withLimits(spec, (signal) => callProvider(store, route, spec, endpoints, signal, now));
}

async function callProvider(store: AccountStore, route: RouteId, spec: SendSpec, endpoints: Endpoints, signal: AbortSignal, now?: () => number): Promise<SendResult> {
  const model = spec.model ?? DEFAULT_MODELS[route];
  const maxBytes = spec.maxOutputBytes ?? SEND_OUTPUT_BYTES;
  const account = await freshAccount(store, route, { endpoints, signal, now, dispatch: spec.dispatch });
  await spec.beforeCall?.(signal);
  signal.throwIfAborted();
  const headers: Record<string, string> = {
    authorization: `Bearer ${account.access}`,
    accept: "text/event-stream",
    "content-type": "application/json",
  };
  let url: string;
  let body: Record<string, unknown>;
  const userMessage = { type: "message", role: "user", content: [{ type: "input_text", text: spec.request }] };
  if (route === "codex") {
    url = endpoints.codexResponses;
    headers["chatgpt-account-id"] = account.accountId!;
    headers["OpenAI-Beta"] = "responses=experimental";
    headers.originator = "packdeck";
    body = { model, instructions: spec.system, input: [userMessage], store: false, stream: true };
  } else {
    url = endpoints.xaiResponses;
    body = {
      model,
      input: [{ type: "message", role: "system", content: spec.system }, userMessage],
      store: false,
      stream: true,
      max_output_tokens: GROK_OUTPUT_TOKENS,
    };
  }
  const post = () => fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal, redirect: "error" });
  const sending = spec.dispatch ? spec.dispatch(post) : post();
  let response: Response;
  try {
    response = await sending;
  } catch (error) {
    if (signal.aborted) throw error;
    throw new PackdeckError(`cannot reach ${new URL(url).host}: ${(error as Error).message}`);
  }
  if (!response.ok) throw await httpFailure(route, response);
  return { route, ...(await readStream(response, maxBytes, model, spec.checkModel, spec.onText)) };
}

async function httpFailure(route: RouteId, response: Response): Promise<PackdeckError> {
  const name = route === "codex" ? "ChatGPT" : "xAI";
  const raw = await readLimited(response, 4096);
  let detail: string | undefined;
  try {
    const parsed = JSON.parse(raw);
    const error = parsed?.error && typeof parsed.error === "object" ? parsed.error : parsed;
    detail = errorCode(error?.code) ?? errorCode(error?.type) ?? errorCode(parsed?.error);
  } catch {
    detail = undefined;
  }
  if (response.status === 401 || response.status === 403) {
    return new PackdeckError(`${name} refused the sign-in (HTTP ${response.status})${detail ? `: ${detail}` : ""}; run packdeck account connect ${route} again`);
  }
  if (response.status === 429) return new PackdeckError(`${name} says the plan's usage limit is reached (HTTP 429)${detail ? `: ${detail}` : ""}`);
  return new PackdeckError(`${name} refused the Send (HTTP ${response.status})${detail ? `: ${detail}` : ""}`);
}

function outputText(response: Record<string, unknown> | undefined): string {
  const output = response?.output;
  if (!Array.isArray(output)) return "";
  let text = "";
  for (const item of output) {
    if (!item || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
  }
  return text;
}

function usageOf(response: Record<string, unknown> | undefined): Record<string, number> | null {
  const usage = response?.usage;
  if (!usage || typeof usage !== "object") return null;
  const picked: Record<string, number> = {};
  for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
    const value = (usage as Record<string, unknown>)[key];
    if (typeof value === "number") picked[key] = value;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

type StreamReply = { model: string; text: string; usage: Record<string, number> | null };

// Reads Responses server-sent events to the finished reply. The text deltas are the reply; the completed
// event's own output stands in when a server sends no deltas. A stream that ends before a completed event,
// or a reply over the byte cap, is refused rather than handed on cut short.
export async function readStream(response: Response, maxBytes: number, requestedModel: string, checkModel?: (name: string) => void, onText?: OnText): Promise<StreamReply> {
  if (!response.body) throw new PackdeckError("the reply was empty");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let text = "";
  let bytes = 0;
  const handle = (data: string): StreamReply | null => {
    if (data === "[DONE]") return null;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data);
    } catch {
      throw new PackdeckError("the reply stream held an unreadable event");
    }
    const type = event.type;
    if (type === "error") {
      const nested = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : event;
      throw stoppedWith(nested);
    }
    const reported = event.response as Record<string, unknown> | undefined;
    if (type === "response.failed") throw stoppedWith(reported?.error);
    if (type === "response.incomplete") {
      const details = reported?.incomplete_details as Record<string, unknown> | undefined;
      throw new PackdeckError(`the reply was cut off${errorCode(details?.reason) ? ` (${details!.reason})` : ""}`);
    }
    const completed = type === "response.completed" || type === "response.done";
    const status = completed ? reported?.status : undefined;
    if (status === "incomplete") throw new PackdeckError("the reply was cut off");
    if (status === "failed" || status === "cancelled") throw stoppedWith(reported?.error, `response ${status}`);
    // Only a finished reply is handed on; queued or in_progress means the text so far is not the answer.
    if (status !== undefined && status !== "completed") throw new PackdeckError(`the AI said the reply is not finished${errorCode(status) ? ` (${status})` : ""}`);
    // After every failure, so a failed reply is still reported by its error code, and before any event's text or
    // result is taken.
    if (typeof reported?.model === "string") checkModel?.(reported.model);
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
      bytes += Buffer.byteLength(event.delta, "utf8");
      if (bytes > maxBytes) throw new PackdeckError(`the reply is over ${maxBytes} bytes`);
      text += event.delta;
      onText?.(event.delta, "reply");
      return null;
    }
    if (completed) {
      const full = text || outputText(reported);
      if (Buffer.byteLength(full, "utf8") > maxBytes) throw new PackdeckError(`the reply is over ${maxBytes} bytes`);
      return { model: typeof reported?.model === "string" ? reported.model : requestedModel, text: full, usage: usageOf(reported) };
    }
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      if (done) buffer += decoder.decode();
      buffer = buffer.replace(/\r\n/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0 || (done && buffer.trim())) {
        const block = boundary >= 0 ? buffer.slice(0, boundary) : buffer;
        buffer = boundary >= 0 ? buffer.slice(boundary + 2) : "";
        const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        const finished = handle(data);
        if (finished) return finished;
      }
      if (buffer.length > maxBytes * 2) throw new PackdeckError(`the reply is over ${maxBytes} bytes`);
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  throw new PackdeckError("the reply ended before the AI finished");
}

function stoppedWith(error: unknown, fallback = "unknown"): PackdeckError {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  return new PackdeckError(`the AI stopped with an error: ${errorCode(record.code) ?? errorCode(record.type) ?? fallback}`);
}

function seconds(ms: number): string {
  const whole = Math.max(1, Math.round(ms / 1000));
  return `${whole} second${whole === 1 ? "" : "s"}`;
}
