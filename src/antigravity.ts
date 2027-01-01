// The Antigravity route: the agy program the person installed, run once per Send as `agy acp` over the Agent
// Client Protocol (JSON-RPC 2.0, one message per line on its stdin and stdout). It runs unmodified, with its own
// default agent, tools, settings and Google sign-in, which Packdeck never reads; Google's Antigravity terms bar a
// third-party app from doing otherwise. So the program's permission questions go to the person, and Packdeck
// never answers one on its own.
//
// An agent with tools must not read text from a download, so reviews, imports and copies are refused before the
// program starts. Each Send runs in an empty scratch folder where the program writes a build's files.
import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { frontMatterText } from "./front-matter.ts";
import { readFolderFiles, readReplyFolder } from "./reply-folder.ts";
import { PackdeckError, STOP_CONFIRM_MS, StopNotConfirmed, visible } from "./store.ts";
import { inStorePackage, spawnOutsidePackage } from "./store-package.ts";
import type { AskPerson, OnText, PermissionAsk, PermissionOption } from "./types.ts";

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

// The protocol's answer for a session that needs a sign-in first (ACP auth_required).
const AUTH_REQUIRED = -32000;
const OPEN_WAIT_MS = 2 * 60 * 1000;
const CANCEL_GRACE_MS = 2_000;
// The agent reports each tool call with its whole input, such as a file's text, so a line may be far longer than
// the reply. Past either limit the program is stopped, so a runaway answer cannot fill memory.
const LINE_CHARS = 8 * 1024 * 1024;
const TOTAL_CHARS = 128 * 1024 * 1024;
const DETAIL_CHARS = 20_000;
const TOOL_CALLS_KEPT = 200;
// Keys that could move the program off the person's plan onto paid API billing.
const PAID_KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"];
// Folders agy may make in its working folder for its own state; they are no part of the build.
const AGY_STATE = /^\.(gemini|agents|antigravity[\w-]*)$/;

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
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of Object.keys(env)) if (PAID_KEYS.includes(key.toUpperCase())) delete env[key];
  return env;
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
function connect(program: AgyProgram, cwd: string, onRequest: RequestHandler, onNotification: (method: string, params: unknown) => void, limits: Limits) {
  // A process group of its own, so the commands and tool servers the agent started are ended with it.
  const env = programEnv(program.env ?? process.env);
  const options = { cwd, env, stdio: ["pipe", "pipe", "ignore"] satisfies ["pipe", "pipe", "ignore"], windowsHide: true, detached: process.platform !== "win32" };
  // The Store package runs agy outside itself, or the new folders agy makes would be redirected.
  const child = inStorePackage()
    ? spawnOutsidePackage(program.command, [...program.args, "acp"], options) as ChildProcessByStdio<Writable, Readable, null>
    : spawn(program.command, [...program.args, "acp"], options);
  const end = (signal: NodeJS.Signals) => {
    if (child.pid === undefined) return;
    if (process.platform !== "win32") {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group is gone, or holds a process this user may not signal; close() tells the two apart.
      }
      return;
    }
    // Windows ends a tree only while its first program runs, so one that left a program behind and exited is
    // beyond reach there.
    if (child.exitCode === null && child.signalCode === null) {
      // A copied environment keeps the case its names were given, and Windows gives this one in more than one.
      const root = Object.entries(env).find(([name]) => name.toUpperCase() === "SYSTEMROOT")?.[1] ?? "C:\\Windows";
      spawnSync(path.join(root, "System32", "taskkill.exe"), ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true, timeout: STOP_CONFIRM_MS });
    }
    child.kill(signal);
  };
  // Only ESRCH shows the process group is gone.
  const groupRuns = () => {
    if (process.platform === "win32" || child.pid === undefined) return false;
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
    return true;
  };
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
      if (process.platform !== "win32") end("SIGKILL");
      for (const waiting of pending.values()) waiting.reject(new PackdeckError("Antigravity stopped before it answered"));
      pending.clear();
      resolve();
    };
    child.once("exit", done);
    // A failed signal is reported as an error too, while the program may still run.
    child.on("error", () => { if (child.pid === undefined) done(); });
  });
  const write = (message: Record<string, unknown>) => {
    if (!exited) child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  const refuse = (words: string) => {
    overflowed = true;
    buffer = "";
    limits.refuse(words);
    end("SIGTERM");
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
        // A permission question waits for the person, so its answer is written whenever they give it.
        const { id, method, params } = message;
        new Promise((resolve) => resolve(onRequest(method, params))).then(
          (result) => write({ id, result: result ?? null }),
          () => write({ id, error: { code: -32601, message: "Packdeck does not answer this request" } }),
        );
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
    // Ends the program: its input first, then a signal and a kill if it or its process group lingers. Returns once
    // both are gone and the last lines are read. Throws StopNotConfirmed when the group outlasts the wait, or when
    // a helper that left the group still holds the output open: the lines not read may hold more of the reply or
    // a refusal, so none of it is used.
    async close(graceMs = CANCEL_GRACE_MS): Promise<void> {
      // Packdeck stops waiting without claiming anything stopped, and lets go so that it can still exit.
      const unconfirmed = (words: string): never => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.unref();
        throw new StopNotConfirmed(words);
      };
      child.stdin.end();
      const started = Date.now();
      let asked = false;
      let killed = false;
      while (!exited || groupRuns()) {
        const waited = Date.now() - started;
        if (!asked && waited >= graceMs) {
          asked = true;
          end("SIGTERM");
        }
        if (!killed && waited >= graceMs * 2) {
          killed = true;
          end("SIGKILL");
        }
        if (waited >= graceMs * 2 + STOP_CONFIRM_MS) unconfirmed(UNCONFIRMED);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      let late: NodeJS.Timeout | undefined;
      const read = await Promise.race([drained.then(() => true), new Promise<boolean>((resolve) => { late = setTimeout(() => resolve(false), graceMs); })]);
      clearTimeout(late);
      if (!read) unconfirmed(UNREAD);
    },
  };
}

const UNREAD = "Antigravity kept its output open after it stopped; Packdeck stopped reading it and used nothing";
const UNCONFIRMED = "Packdeck could not confirm that Antigravity and the programs it started have stopped";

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
  // The agent uses its own file and terminal tools, under its own permission rules; Packdeck offers none.
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "packdeck", title: "Packdeck", version: "0.1.0" },
};

const SIGNED_OUT = "Antigravity is not signed in; run agy in a terminal, sign in there, then Send again";

type Stage = "start" | "reply";
const REFUSED: Record<Stage, (code: number) => string> = {
  start: (code) => `Antigravity refused to start the Send (error ${code}); check that agy runs in a terminal`,
  reply: (code) => `Antigravity stopped the Send with error ${code}`,
};

function startupFailure(error: unknown, stage: Stage): unknown {
  if (error instanceof AcpError && error.code === AUTH_REQUIRED) return new PackdeckError(SIGNED_OUT);
  if (error instanceof AcpError) return new PackdeckError(REFUSED[stage](error.code));
  return error;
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

// Everything the agent said the call would do. Hidden characters are
// spelled out and a cut is named, so the person can reject what they cannot read.
function callDetail(call: Record<string, unknown>): string {
  const parts: string[] = [];
  const input = call.rawInput;
  if (isRecord(input)) for (const [key, value] of Object.entries(input)) parts.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`);
  else if (input !== undefined && input !== null) parts.push(typeof input === "string" ? input : JSON.stringify(input, null, 2));
  for (const item of Array.isArray(call.content) ? call.content.filter(isRecord) : []) {
    if (item.type === "diff" && typeof item.newText === "string") parts.push(`Changes ${String(item.path)}\nBefore:\n${typeof item.oldText === "string" ? item.oldText : ""}\nAfter:\n${item.newText}`);
    else if (item.type === "content" && isRecord(item.content) && typeof item.content.text === "string") parts.push(item.content.text);
  }
  for (const item of Array.isArray(call.locations) ? call.locations.filter(isRecord) : []) {
    if (typeof item.path === "string") parts.push(`At ${item.path}${typeof item.line === "number" ? `:${item.line}` : ""}`);
  }
  const whole = visible(parts.join("\n"));
  return whole.length > DETAIL_CHARS ? `${whole.slice(0, DETAIL_CHARS)}\n[${whole.length - DETAIL_CHARS} more characters are not shown; reject this if you cannot judge it]` : whole;
}

function permissionOptions(params: unknown): { ids: string[]; options: PermissionOption[] } {
  const offered = isRecord(params) && Array.isArray(params.options) ? params.options.filter(isRecord) : [];
  const usable = offered.filter((option) => typeof option.optionId === "string");
  return {
    ids: usable.map((option) => option.optionId as string),
    options: usable.map((option) => ({ id: option.optionId as string, name: visible(String(option.name ?? option.optionId)).slice(0, 200), kind: typeof option.kind === "string" ? option.kind : "" })),
  };
}

const CANCELLED = { outcome: { outcome: "cancelled" } };

export interface BuildFolder {
  kind: "skill" | "plugin";
  // The draft being fixed, whose name a fix reply keeps; absent for a new build.
  fix?: { name: string; description: string };
}

// The reply the files in the scratch folder make, or null when the program wrote none there.
function folderReply(folder: string, build: BuildFolder): string | null {
  for (const entry of fs.readdirSync(folder)) if (AGY_STATE.test(entry)) fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
  if (fs.readdirSync(folder).length === 0) return null;
  if (!build.fix) return JSON.stringify(readReplyFolder(folder, build.kind));
  const { name, description } = build.fix;
  const files = readFolderFiles(folder);
  const skill = files.find((file) => file.path === `${name}/SKILL.md`);
  return JSON.stringify({ fix: true, name, description: (build.kind === "skill" && skill && frontMatterText(skill.text, "description")) || description, files });
}

export interface AntigravitySpec {
  program: AgyProgram;
  purpose: SendPurpose | undefined;
  request: string;
  // Sent after the request as a second text of the same prompt.
  instruction: string;
  model?: string;
  // Set for a build or fix, whose files the program writes into the scratch folder.
  build?: BuildFolder;
  maxOutputBytes: number;
  signal: AbortSignal;
  beforeCall?: (signal: AbortSignal) => void | Promise<void>;
  onText?: OnText;
  // Shows one permission question to the person and resolves with the option they chose, or null for none.
  // Absent where nobody can be asked: the first question then stops the Send.
  ask?: AskPerson;
}

export async function antigravitySend(spec: AntigravitySpec): Promise<{ model: string; text: string; usage: Record<string, number> | null }> {
  if (!antigravityAllows(spec.purpose)) {
    const what = spec.purpose ? `a ${spec.purpose.prompt} request of ${spec.purpose.copied ? "a copied" : spec.purpose.draft === "import" ? "an import" : `a ${spec.purpose.draft}`} draft` : "a request without a named prompt";
    throw new PackdeckError(`Antigravity takes only build, fix and mix requests of AI-built drafts, never reviews or imported or copied files; ${what} is refused. Send it through Codex, Grok Build or Claude Code, or copy the request into your own AI app instead`, "REFUSED");
  }
  if (spec.signal.aborted) throw stopped(spec.signal, "Send cancelled");
  const stop = new AbortController();
  // Aborts when the Send stops or ends, so no question stays open in front of the person.
  const over = new AbortController();
  stop.signal.addEventListener("abort", () => over.abort(), { once: true });
  const fail = (words: string) => stop.abort(new PackdeckError(words));
  const forward = () => stop.abort(spec.signal.reason);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-agy-"));
  let sessionId = "";
  let model: string | null = null;
  let switched: string | null = null;
  let wanted = false;
  let prompting = false;
  let text = "";
  // Where the answer after the latest tool call starts; what the agent said before it is narration.
  let answerStart = 0;
  let bytes = 0;
  const calls = new Map<string, Record<string, unknown>>();
  let asking: Promise<unknown> = Promise.resolve();
  const reported = (update: Record<string, unknown>) => {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    if (!id) return;
    calls.set(id, { ...calls.get(id), ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== null && value !== undefined)) });
    if (calls.size > TOOL_CALLS_KEPT) calls.delete(calls.keys().next().value!);
  };
  const permission = (params: unknown): Promise<unknown> => {
    const named = isRecord(params) && isRecord(params.toolCall) ? params.toolCall : {};
    reported(named);
    const call = calls.get(String(named.toolCallId)) ?? named;
    const { ids, options } = permissionOptions(params);
    if (!prompting || options.length === 0) return Promise.resolve(CANCELLED);
    if (!spec.ask) {
      fail("Antigravity asked for a permission and nothing here can show it to you; nothing was applied");
      return Promise.resolve(CANCELLED);
    }
    const ask: PermissionAsk = { title: visible(String(call.title ?? "Antigravity asks for permission")).slice(0, 300), kind: typeof call.kind === "string" ? visible(call.kind).slice(0, 40) : "other", detail: callDetail(call), options };
    // One question at a time, in the order the agent asked them.
    const answer = asking.then(async () => {
      if (over.signal.aborted) return CANCELLED;
      const chosen = await new Promise<string | null>((resolve) => {
        const give = () => resolve(null);
        over.signal.addEventListener("abort", give, { once: true });
        // Called from a then, so an ask that throws answers as one that rejects: with no choice.
        Promise.resolve().then(() => spec.ask!(ask, over.signal)).then(resolve, give).finally(() => over.signal.removeEventListener("abort", give));
      });
      return !over.signal.aborted && chosen !== null && ids.includes(chosen) ? { outcome: { outcome: "selected", optionId: chosen } } : CANCELLED;
    });
    asking = answer;
    return answer;
  };
  let outcome!: { model: string; text: string; usage: Record<string, number> | null };
  try {
    spec.signal.addEventListener("abort", forward, { once: true });
    if (spec.signal.aborted) forward();
    const acp = connect(
      spec.program,
      scratch,
      (method, params) => {
        if (method === "session/request_permission") return permission(params);
        throw new Error("not offered");
      },
      (method, params) => {
        if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return;
        const update = params.update;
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
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          reported(update);
          answerStart = text.length;
          return;
        }
        if (!isRecord(update.content) || update.content.type !== "text" || typeof update.content.text !== "string") return;
        if (update.sessionUpdate === "agent_message_chunk") {
          bytes += Buffer.byteLength(update.content.text, "utf8");
          if (bytes > spec.maxOutputBytes) return fail(`the reply is over ${spec.maxOutputBytes} bytes`);
          text += update.content.text;
          spec.onText?.(update.content.text, "reply");
        }
        if (update.sessionUpdate === "agent_thought_chunk") spec.onText?.(update.content.text, "thinking");
      },
      { lineChars: Math.max(LINE_CHARS, spec.maxOutputBytes * 6), totalChars: TOTAL_CHARS, refuse: fail, stop: stop.signal },
    );
    let stage: Stage = "start";
    try {
      await bounded(acp.request("initialize", INITIALIZE), stop.signal, OPEN_WAIT_MS);
      // The session and its first model are taken as its answer is read, so an update right behind it counts.
      const opened = await bounded(acp.request("session/new", { cwd: scratch, mcpServers: [] }, (answer) => {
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
        const answer = await bounded(acp.request(method, params), stop.signal, OPEN_WAIT_MS);
        // The configuration answer carries the session's options, so it must name the model now running; the
        // older session/set_model answers with an empty result, so there only a contrary report refuses it.
        const named = modelChoice(answer).current ?? switched;
        if (named === null && method === "session/set_config_option") throw new PackdeckError(`Antigravity did not confirm the model ${spec.model}`);
        if (named !== null && named !== spec.model) throw new PackdeckError(`Antigravity did not switch to the model ${spec.model}`);
        model = spec.model;
      }
      await spec.beforeCall?.(stop.signal);
      if (stop.signal.aborted) throw stop.signal.reason;
      stage = "reply";
      prompting = true;
      const prompt = [{ type: "text", text: spec.request }, { type: "text", text: spec.instruction }];
      const result = await bounded(acp.request("session/prompt", { sessionId, prompt }), stop.signal);
      prompting = false;
      if (stop.signal.aborted) throw stop.signal.reason;
      const reason = isRecord(result) ? result.stopReason : undefined;
      if (reason === "max_tokens" || reason === "max_turn_requests") throw new PackdeckError("the reply was cut off");
      if (reason === "refusal") throw new PackdeckError("Antigravity refused the request, which can mean the plan's limit is reached");
      if (reason === "cancelled") throw new PackdeckError("Send cancelled");
      if (reason !== "end_turn") throw new PackdeckError("Antigravity did not finish the reply");
      outcome = { model: model ?? "antigravity default", text: text.slice(answerStart).trim() ? text.slice(answerStart) : text, usage: usageOf(result) };
    } catch (error) {
      if (stop.signal.aborted) throw stopped(stop.signal, "Send cancelled");
      throw startupFailure(error, stage);
    } finally {
      // The cancel stays attached until the program has stopped and its last lines are read, so a cancel or an
      // overflow that comes while it stops still undoes the reply. The open questions are answered as cancelled
      // before the program's input closes.
      over.abort();
      await asking;
      if (prompting && sessionId) acp.notify("session/cancel", { sessionId });
      await acp.close();
    }
    if (stop.signal.aborted) throw stopped(stop.signal, "Send cancelled");
    // Read once the program has stopped, so no file changes while it is read.
    const written = spec.build ? folderReply(scratch, spec.build) : null;
    if (written !== null) {
      if (Buffer.byteLength(written, "utf8") > spec.maxOutputBytes) throw new PackdeckError(`the reply is over ${spec.maxOutputBytes} bytes`);
      outcome = { ...outcome, text: written };
    }
    if (!outcome.text) throw new PackdeckError("the reply was empty");
    return outcome;
  } finally {
    over.abort();
    spec.signal.removeEventListener("abort", forward);
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      // A helper the stopped program left may still hold it; the system's temporary folder keeps it.
    }
  }
}
