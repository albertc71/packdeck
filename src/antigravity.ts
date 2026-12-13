// The Antigravity route: the agy program the person installed, run once per Send over the Agent Client
// Protocol (JSON-RPC 2.0, one message per line on its stdin and stdout). The program holds the person's own
// Google sign-in; Packdeck never reads it, never calls Google itself and holds no Google credential.
//
// Antigravity's own tools are left out by a custom agent in a folder Packdeck owns, but a program that cannot
// load that agent falls back to its default one, with its own shell, file and web tools, and says so only in
// words. So every Send runs in an empty scratch folder, refuses every permission question and stops at the
// first tool call, and Antigravity never reads untrusted files: reviews and fixes of imported drafts are
// refused before the program starts, as Infinitary keeps Antigravity off untrusted readers.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";
import type { OnText } from "./types.ts";
import { renameRetrying } from "./accounts.ts";

export interface AgyProgram {
  command: string;
  args: string[];
  // The environment the program starts from, before Packdeck removes the paid-billing keys; the process's own
  // when absent.
  env?: NodeJS.ProcessEnv;
}

// What a Send carries: the built-in prompt its request was rendered from and the kind of draft it serves.
export interface SendPurpose {
  prompt: string;
  draft: string;
  // True for a draft that is a copy of an existing skill: its files came from a library or installed skill, not from
  // an AI the person asked, so Antigravity never reads them.
  copied?: boolean;
}

// The only requests Antigravity may take. A build draft's files come from an AI the person asked, a mix
// names packs and skills already in the library; an imported draft holds files from a download.
export const ANTIGRAVITY_SENDS: readonly SendPurpose[] = [
  { prompt: "build-skill", draft: "build" },
  { prompt: "build-plugin", draft: "build" },
  { prompt: "fix-findings", draft: "build" },
  { prompt: "mix", draft: "mix" },
];

export function antigravityAllows(purpose: SendPurpose | undefined): boolean {
  return purpose !== undefined && purpose.copied !== true && ANTIGRAVITY_SENDS.some((allowed) => allowed.prompt === purpose.prompt && allowed.draft === purpose.draft);
}

export const ANTIGRAVITY_AGENT = "packdeck-send";
// The custom agent's isolation (excludeDefaultComponents, inheritCustomizations) was checked from this release.
export const AGY_OLDEST = "1.5.20";
// The protocol's answer for a session that needs a sign-in first (ACP auth_required).
const AUTH_REQUIRED = -32000;
const OPEN_WAIT_MS = 2 * 60 * 1000;
export const CHECK_WAIT_MS = 20_000;
const CANCEL_GRACE_MS = 2_000;
// The longest line the sign-in check reads. A Send reads lines up to six times its reply limit, since JSON
// can spell one character in six, and SEND_LINES such lines in all; past either the program is stopped, so a
// runaway answer cannot fill memory.
const CHECK_LINE_CHARS = 1024 * 1024;
const SEND_LINES = 16;
// Keys that could move the program off the person's plan onto paid API billing.
const PAID_KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"];

// The folders an install puts agy in, then the search path. Windows installs it under %LOCALAPPDATA%\agy\bin;
// Windows names its variables without regard to case (Path, LocalAppData) and lets a search path entry be quoted.
export function findAgy(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): AgyProgram | null {
  const windows = platform === "win32";
  const read = (name: string): string | undefined => {
    if (!windows) return env[name];
    const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name && env[candidate] !== undefined);
    return key === undefined ? undefined : env[key];
  };
  const name = windows ? "agy.exe" : "agy";
  const home = read("HOME") ?? read("USERPROFILE") ?? os.homedir();
  const known = windows
    ? [path.join(read("LOCALAPPDATA") || path.join(home, "AppData", "Local"), "agy", "bin")]
    : [path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  const searchPath = (read("PATH") ?? "").split(windows ? ";" : ":").map((entry) => (windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry));
  for (const dir of [...known, ...searchPath]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        if (!windows) fs.accessSync(candidate, fs.constants.X_OK);
        return { command: candidate, args: [], env };
      }
    } catch {
      continue;
    }
  }
  return null;
}

function programEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, AGY_CLI_DISABLE_AUTO_UPDATE: "1", AGY_CLI_HIDE_ACCOUNT_INFO: "1" };
  for (const key of Object.keys(env)) if (PAID_KEYS.includes(key.toUpperCase())) delete env[key];
  return env;
}

export function versionAtLeast(version: string, oldest: string): boolean {
  const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10));
  const have = parse(version);
  const need = parse(oldest);
  for (let index = 0; index < need.length; index++) {
    const a = Number.isFinite(have[index]) ? have[index] : 0;
    if (a !== need[index]) return a > need[index];
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

class AcpError extends Error {
  code: number;
  constructor(code: number) {
    super(`Antigravity answered with error ${code}`);
    this.code = code;
  }
}

type RequestHandler = (method: string, params: unknown) => unknown;

interface Limits {
  // The longest line and the most characters in all read from the program; past either, or at a message a
  // handler cannot read, refuse is called with the words to stop on, the program is stopped and nothing more
  // is read.
  lineChars: number;
  totalChars: number;
  refuse: (words: string) => void;
  // Once stopped, no request is written to the program: a refusal that arrives with an answer must not be
  // followed by the next request, least of all the prompt.
  stop: AbortSignal;
}

// One program and its JSON-RPC lines. The program's own words, on stderr or in an error message, are never
// shown: like a provider's, they could repeat something private; an error is told by its code.
function connect(program: AgyProgram, args: string[], cwd: string, onRequest: RequestHandler, onNotification: (method: string, params: unknown) => void, limits: Limits) {
  const child = spawn(program.command, [...program.args, ...args], { cwd, env: programEnv(program.env ?? process.env), stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; onAnswer?: (result: unknown) => void }>();
  let nextId = 1;
  let buffer = "";
  let total = 0;
  let overflowed = false;
  let exited = false;
  const drained = new Promise<void>((resolve) => child.stdout.once("close", resolve));
  const exit = new Promise<void>((resolve) => {
    const done = () => {
      if (exited) return;
      exited = true;
      for (const waiting of pending.values()) waiting.reject(new PackdeckError("Antigravity stopped before it answered"));
      pending.clear();
      resolve();
    };
    child.once("exit", done);
    child.once("error", done);
  });
  const write = (message: Record<string, unknown>) => {
    if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const refuse = (words: string) => {
    overflowed = true;
    buffer = "";
    limits.refuse(words);
    child.kill();
  };
  const overflow = () => refuse(`Antigravity sent a message over ${limits.lineChars} characters, or over ${limits.totalChars} in all; Packdeck stopped it`);
  // A handler that cannot read a message stops the Send the same way, instead of throwing out of the stream.
  const unreadable = () => refuse("Antigravity sent a message Packdeck could not read; Packdeck stopped it");
  child.stdin.on("error", () => undefined);
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (overflowed) return;
    total += chunk.length;
    if (total > limits.totalChars) return overflow();
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      if (newline > limits.lineChars) return overflow();
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(message) || message.jsonrpc !== "2.0") continue;
      if (typeof message.method === "string") {
        if (message.id === undefined || message.id === null) {
          try {
            onNotification(message.method, message.params);
          } catch {
            return unreadable();
          }
          continue;
        }
        try {
          write({ id: message.id, result: onRequest(message.method, message.params) ?? null });
        } catch {
          write({ id: message.id, error: { code: -32601, message: "Packdeck does not answer this request" } });
        }
        continue;
      }
      if (typeof message.id !== "number") continue;
      const waiting = pending.get(message.id);
      if (!waiting) continue;
      pending.delete(message.id);
      if (isRecord(message.error)) waiting.reject(new AcpError(typeof message.error.code === "number" ? message.error.code : 0));
      else {
        // Read where the answer sits among the program's lines, before the lines after it.
        try {
          waiting.onAnswer?.(message.result);
        } catch {
          // The request has left pending, so the exit no longer settles it; settle it here, or its wait outlives the Send.
          waiting.reject(new PackdeckError("Antigravity sent a message Packdeck could not read"));
          return unreadable();
        }
        waiting.resolve(message.result);
      }
    }
    if (buffer.length > limits.lineChars) overflow();
  });
  return {
    request(method: string, params: unknown, onAnswer?: (result: unknown) => void): Promise<unknown> {
      if (limits.stop.aborted) return Promise.reject(limits.stop.reason);
      if (exited) return Promise.reject(new PackdeckError("Antigravity stopped before it answered"));
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, onAnswer });
        write({ id, method, params });
      });
    },
    notify(method: string, params: unknown) {
      write({ method, params });
    },
    // Ends the program: its input first, then a kill if it lingers. Resolves once it has exited, true when its
    // last lines were read, or false when a helper it started still held the output open after the grace:
    // Packdeck then stops reading, and the lines it did not read may hold a tool report, so the caller refuses.
    async close(graceMs = CANCEL_GRACE_MS): Promise<boolean> {
      if (!exited) {
        child.stdin.end();
        const soft = setTimeout(() => { if (!exited) child.kill(); }, graceMs);
        const hard = setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, graceMs * 2);
        await exit;
        clearTimeout(soft);
        clearTimeout(hard);
      }
      let late: NodeJS.Timeout | undefined;
      const read = await Promise.race([drained.then(() => true), new Promise<boolean>((resolve) => { late = setTimeout(() => resolve(false), graceMs); })]);
      clearTimeout(late);
      if (!read) child.stdout.destroy();
      return read;
    },
  };
}

type Connection = ReturnType<typeof connect>;

const UNREAD = "Antigravity kept its output open after it stopped; Packdeck stopped reading it and used nothing";

function stopped(signal: AbortSignal, words: string): PackdeckError {
  return signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError(words);
}

// Races a step against the Send's stop; the program keeps running until the caller closes it.
function bounded<T>(step: Promise<T>, stop: AbortSignal, waitMs?: number, slow?: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onStop = () => reject(stopped(stop, "Send cancelled"));
    if (stop.aborted) {
      // The step was refused unsent; its own rejection is answered here so it is not reported as unhandled.
      step.catch(() => undefined);
      return onStop();
    }
    const timer = waitMs === undefined ? undefined : setTimeout(() => reject(new PackdeckError(slow ?? "Antigravity did not answer in time")), waitMs);
    stop.addEventListener("abort", onStop, { once: true });
    step.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      stop.removeEventListener("abort", onStop);
    });
  });
}

const INITIALIZE = {
  protocolVersion: 1,
  // No file or terminal access is offered to the program.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "packdeck", title: "Packdeck", version: "0.1.0" },
};

const SIGNED_OUT = "Antigravity is not signed in; run packdeck account connect antigravity";

type Stage = "start" | "reply" | "check";
const REFUSED: Record<Stage, (code: number) => string> = {
  start: (code) => `Antigravity refused to start the Send (error ${code})`,
  reply: (code) => `Antigravity stopped the Send with error ${code}`,
  check: (code) => `Antigravity refused the sign-in check (error ${code})`,
};

function startupFailure(error: unknown, stage: Stage): unknown {
  if (error instanceof AcpError && error.code === AUTH_REQUIRED) return new PackdeckError(SIGNED_OUT);
  if (error instanceof AcpError) return new PackdeckError(REFUSED[stage](error.code));
  return error;
}

// Only the numbers of the version are ever shown, never the program's other words.
function checkVersion(init: unknown): void {
  const info = isRecord(init) && isRecord(init.agentInfo) ? init.agentInfo : {};
  const named = /^(\d{1,6}\.\d{1,6}(?:\.\d{1,6})?)(?:[-+][0-9A-Za-z.-]{1,64})?$/.exec(typeof info.version === "string" ? info.version : "");
  if (!named) throw new PackdeckError(`Antigravity did not name its version; Send needs agy ${AGY_OLDEST} or later`);
  if (!versionAtLeast(named[1], AGY_OLDEST)) throw new PackdeckError(`Antigravity ${named[1]} is too old for Send; update agy to ${AGY_OLDEST} or later`);
}

interface ModelChoice {
  current: string | null;
  offered: string[];
  // How this session switches its model: its model option, or the older model choice.
  select: ((sessionId: string, model: string) => [method: string, params: unknown]) | null;
}

// The session's model, from its model option (found by id or by category, its values flat or in groups) or,
// from a program that has none, its model choice. An answer that names neither leaves current null.
function modelChoice(source: unknown): ModelChoice {
  const none: ModelChoice = { current: null, offered: [], select: null };
  if (!isRecord(source)) return none;
  const options = Array.isArray(source.configOptions) ? source.configOptions.filter(isRecord) : [];
  const option = options.find((item) => item.id === "model") ?? options.find((item) => item.category === "model");
  if (option && typeof option.id === "string") {
    const configId = option.id;
    // Values are flat or in one level of groups; anything nested deeper is read as offering nothing.
    const values = (items: unknown, depth = 0): string[] => (Array.isArray(items) && depth < 2 ? items.flatMap((item) => (!isRecord(item) ? [] : typeof item.value === "string" ? [item.value] : values(item.options, depth + 1))) : []);
    return {
      current: typeof option.currentValue === "string" ? option.currentValue : null,
      offered: values(option.options),
      select: (sessionId, model) => ["session/set_config_option", { sessionId, configId, value: model }],
    };
  }
  if (isRecord(source.models)) {
    const models = source.models;
    const available = Array.isArray(models.availableModels) ? models.availableModels.filter(isRecord) : [];
    return {
      current: typeof models.currentModelId === "string" ? models.currentModelId : null,
      offered: available.flatMap((item) => (typeof item.modelId === "string" ? [item.modelId] : [])),
      select: (sessionId, model) => ["session/set_model", { sessionId, modelId: model }],
    };
  }
  return none;
}

// The model a session update says now answers, or null for an update about something else.
function modelUpdate(update: Record<string, unknown>): string | null {
  if (update.sessionUpdate === "config_option_update") return modelChoice(update).current;
  if (update.sessionUpdate === "current_model_update") return typeof update.currentModelId === "string" ? update.currentModelId : typeof update.modelId === "string" ? update.modelId : null;
  return null;
}

function usageOf(result: unknown): Record<string, number> | null {
  const usage = isRecord(result) && isRecord(result.usage) ? result.usage : null;
  if (!usage) return null;
  const picked: Record<string, number> = {};
  for (const [from, to] of [["inputTokens", "input_tokens"], ["outputTokens", "output_tokens"], ["totalTokens", "total_tokens"]]) {
    if (typeof usage[from] === "number") picked[to] = usage[from] as number;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

// The custom agent's file: its body is the Send prompt, the agent's whole system prompt, and it leaves out the
// program's own tools, the person's rules, skills and hooks, and tool servers. Another Send's program may be
// reading it at this moment, and one that finds it half written falls back to its default agent with its own
// tools; so a file that already says this is left alone, and a changed one is written beside it and renamed
// over it, which a reader sees whole or not at all.
function writeAgent(folder: string, system: string): void {
  let dir = folder;
  for (const part of ["config", "agents", ANTIGRAVITY_AGENT]) {
    dir = path.join(dir, part);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!fs.lstatSync(dir).isDirectory()) throw new PackdeckError(`${dir} is not a plain folder; remove it`);
  }
  const file = path.join(dir, "agent.md");
  const agent = `---\nname: ${ANTIGRAVITY_AGENT}\ndescription: Answers one Packdeck request with one JSON object.\nexcludeDefaultComponents: true\ninheritCustomizations: false\ninheritMcp: false\n---\n${system}\n`;
  try {
    if (fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8") === agent) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = path.join(dir, `.agent-${process.pid}-${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, agent, { mode: 0o600, flag: "wx" });
  try {
    renameRetrying(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export interface AntigravitySpec {
  program: AgyProgram;
  // Packdeck's own folder for the program (--gemini-dir), never the person's ~/.gemini; made and checked only
  // for a Send that may start.
  folder: () => string;
  purpose: SendPurpose | undefined;
  system: string;
  request: string;
  model?: string;
  maxOutputBytes: number;
  signal: AbortSignal;
  beforeCall?: (signal: AbortSignal) => void | Promise<void>;
  onText?: OnText;
}

export async function antigravitySend(spec: AntigravitySpec): Promise<{ model: string; text: string; usage: Record<string, number> | null }> {
  if (!antigravityAllows(spec.purpose)) {
    const what = spec.purpose ? `a ${spec.purpose.prompt} request of ${spec.purpose.draft === "import" ? "an" : "a"} ${spec.purpose.draft} draft` : "a request without a named prompt";
    throw new PackdeckError(`Antigravity takes only build, fix and mix requests of AI-built drafts, never reviews or imported files; ${what} is refused. Send it through Codex, Grok Build or Claude Code, or copy the request into your own AI app instead`);
  }
  if (spec.signal.aborted) throw stopped(spec.signal, "Send cancelled");
  const folder = spec.folder();
  writeAgent(folder, spec.system);
  const stop = new AbortController();
  const fail = (words: string) => stop.abort(new PackdeckError(words));
  const forward = () => stop.abort(spec.signal.reason);
  let scratch: string | undefined;
  let acp: Connection | undefined;
  let sessionId = "";
  let model: string | null = null;
  let switched: string | null = null;
  let wanted = false;
  let prompting = false;
  let text = "";
  let bytes = 0;
  let outcome!: { model: string; text: string; usage: Record<string, number> | null };
  const toolWords = "Antigravity tried to use a tool; Packdeck refused it and stopped the Send, so nothing was applied";
  const lineChars = spec.maxOutputBytes * 6 + 64 * 1024;
  try {
    spec.signal.addEventListener("abort", forward, { once: true });
    if (spec.signal.aborted) forward();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agy-"));
    acp = connect(
      spec.program,
      ["acp", "--gemini-dir", folder, "--agent", ANTIGRAVITY_AGENT, "--include-default-customizations=false", "--disable-telemetry"],
      scratch,
      (method, params) => {
        // Every question is refused, with the program's reject-once option when it offers one, otherwise as
        // cancelled, which leaves no lasting rule in the program's settings; any question at all means the
        // program meant to run something, so the Send stops.
        fail(toolWords);
        if (method !== "session/request_permission") throw new Error("refused");
        const options = isRecord(params) && Array.isArray(params.options) ? params.options.filter(isRecord) : [];
        const reject = options.find((option) => option.kind === "reject_once");
        return typeof reject?.optionId === "string" ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
      },
      (method, params) => {
        if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return;
        const update = params.update;
        // A tool report stops the Send whichever session it names, including one sent before session/new answers.
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          fail(toolWords);
          return;
        }
        if (!sessionId || params.sessionId !== sessionId) return;
        const named = modelUpdate(update);
        if (named !== null) {
          model = named;
          switched = named;
          // An update can come after the switch's answer: one naming another model stops the Send there.
          if (spec.model && wanted && named !== spec.model) fail(`Antigravity did not switch to the model ${spec.model}`);
          return;
        }
        if (!prompting) return;
        if (update.sessionUpdate === "agent_message_chunk" && isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          bytes += Buffer.byteLength(update.content.text, "utf8");
          if (bytes > spec.maxOutputBytes) {
            fail(`the reply is over ${spec.maxOutputBytes} bytes`);
            return;
          }
          text += update.content.text;
          spec.onText?.(update.content.text, "reply");
        }
        if (update.sessionUpdate === "agent_thought_chunk" && isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
          spec.onText?.(update.content.text, "thinking");
        }
      },
      { lineChars, totalChars: lineChars * SEND_LINES, refuse: fail, stop: stop.signal },
    );
    const connection = acp;
    let stage: Stage = "start";
    try {
      checkVersion(await bounded(connection.request("initialize", INITIALIZE), stop.signal, OPEN_WAIT_MS));
      // The session and its first model are taken as its answer is read, so an update right behind it counts.
      const opened = await bounded(connection.request("session/new", { cwd: scratch, mcpServers: [] }, (answer) => {
        sessionId = isRecord(answer) && typeof answer.sessionId === "string" ? answer.sessionId : "";
        model = modelChoice(answer).current;
        if (spec.model && model === spec.model) wanted = true;
      }), stop.signal, OPEN_WAIT_MS);
      if (!sessionId) throw new PackdeckError("Antigravity opened no session");
      const choice = modelChoice(opened);
      // From here on, an update naming another model than the one asked for stops the Send.
      if (spec.model) wanted = true;
      if (spec.model && spec.model !== model) {
        if (!choice.select || !choice.offered.includes(spec.model)) throw new PackdeckError(`Antigravity does not offer the model ${spec.model} on this sign-in${choice.offered.length ? `; it offers ${choice.offered.join(", ")}` : ""}`);
        switched = null;
        const [method, params] = choice.select(sessionId, spec.model);
        const answer = await bounded(connection.request(method, params), stop.signal, OPEN_WAIT_MS);
        // The configuration answer carries the session's options, so it must name the model now running; the
        // older session/set_model answers with an empty result, so there only a contrary report refuses it.
        const reported = modelChoice(answer).current ?? switched;
        if (reported === null && method === "session/set_config_option") throw new PackdeckError(`Antigravity did not confirm the model ${spec.model}`);
        if (reported !== null && reported !== spec.model) throw new PackdeckError(`Antigravity did not switch to the model ${spec.model}`);
        model = spec.model;
      }
      await spec.beforeCall?.(stop.signal);
      if (stop.signal.aborted) throw stop.signal.reason;
      stage = "reply";
      prompting = true;
      const result = await bounded(connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text: spec.request }] }), stop.signal);
      prompting = false;
      if (stop.signal.aborted) throw stop.signal.reason;
      const reason = isRecord(result) ? result.stopReason : undefined;
      if (reason === "max_tokens" || reason === "max_turn_requests") throw new PackdeckError("the reply was cut off");
      if (reason === "refusal") throw new PackdeckError("Antigravity refused the request, which can mean the plan's limit is reached");
      if (reason === "cancelled") throw new PackdeckError("Send cancelled");
      if (reason !== "end_turn") throw new PackdeckError("Antigravity did not finish the reply");
      if (!text) throw new PackdeckError("the reply was empty");
      outcome = { model: model ?? "antigravity default", text, usage: usageOf(result) };
    } catch (error) {
      if (stop.signal.aborted) throw stopped(stop.signal, "Send cancelled");
      throw startupFailure(error, stage);
    }
  } finally {
    // The cancel stays attached until the program has stopped and its last lines are read, so a cancel, a tool
    // report or an overflow that comes while it stops still undoes the reply below.
    if (acp) {
      if (prompting && sessionId) acp.notify("session/cancel", { sessionId });
      if (!(await acp.close())) fail(UNREAD);
    }
    spec.signal.removeEventListener("abort", forward);
    if (scratch) {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        // An empty folder the stopped program's helper may still hold; the system's temporary folder keeps it.
      }
    }
  }
  if (stop.signal.aborted) throw stopped(stop.signal, "Send cancelled");
  return outcome;
}

export interface SignInCheck {
  waitMs?: number;
  signal?: AbortSignal;
}

// Asks the program whether it is signed in by opening and closing a session, with no prompt, so it spends
// nothing of the plan. Only an opened session counts as signed in.
export async function antigravitySignedIn(program: AgyProgram, folder: string, options: SignInCheck = {}): Promise<boolean> {
  const signal = options.signal;
  if (signal?.aborted) throw stopped(signal, "sign-in cancelled");
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new PackdeckError("Antigravity did not answer in time")), options.waitMs ?? CHECK_WAIT_MS);
  const forward = () => stop.abort(stopped(signal!, "sign-in cancelled"));
  signal?.addEventListener("abort", forward, { once: true });
  let acp: Connection | undefined;
  let signedIn = false;
  try {
    acp = connect(program, ["acp", "--gemini-dir", folder, "--include-default-customizations=false", "--disable-telemetry"], folder, () => {
      throw new Error("refused");
    }, () => undefined, { lineChars: CHECK_LINE_CHARS, totalChars: CHECK_LINE_CHARS * SEND_LINES, refuse: (words) => stop.abort(new PackdeckError(words)), stop: stop.signal });
    checkVersion(await bounded(acp.request("initialize", INITIALIZE), stop.signal));
    const opened = await bounded(acp.request("session/new", { cwd: folder, mcpServers: [] }), stop.signal);
    const sessionId = isRecord(opened) && typeof opened.sessionId === "string" ? opened.sessionId : "";
    // A program that does not close the session is still signed in; only a cancel or the time limit counts.
    if (sessionId) await bounded(acp.request("session/close", { sessionId }), stop.signal, 2_000).catch(() => undefined);
    signedIn = sessionId !== "";
  } catch (error) {
    if (stop.signal.aborted) throw stopped(stop.signal, "sign-in cancelled");
    if (!(error instanceof AcpError && error.code === AUTH_REQUIRED)) throw startupFailure(error, "check");
  } finally {
    if (acp && !(await acp.close(500))) stop.abort(new PackdeckError(UNREAD));
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
  if (stop.signal.aborted) throw stopped(stop.signal, "sign-in cancelled");
  return signedIn;
}

// The program's own sign-in through Google's page: it prints the link and reads the code the page shows from
// the person's terminal. Its output goes to Packdeck's error stream, so a command's --json output stays one
// JSON object. Its exit says whether it signed in.
export function antigravityLogin(program: AgyProgram, folder: string, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new PackdeckError("sign-in cancelled"));
  return new Promise((resolve, reject) => {
    const child = spawn(program.command, [...program.args, "acp", "--gemini-dir", folder, "--login"], { cwd: folder, env: programEnv(program.env ?? process.env), stdio: ["inherit", 2, "inherit"] });
    const stopChild = () => child.kill();
    signal.addEventListener("abort", stopChild, { once: true });
    child.once("error", () => {
      signal.removeEventListener("abort", stopChild);
      reject(new PackdeckError("could not start Antigravity's sign-in"));
    });
    child.once("exit", (code) => {
      signal.removeEventListener("abort", stopChild);
      if (signal.aborted) reject(new PackdeckError("sign-in cancelled"));
      else if (code === 0) resolve();
      else reject(new PackdeckError("Antigravity's sign-in did not finish"));
    });
  });
}
