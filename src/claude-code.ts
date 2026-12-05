// The Claude Code route: Packdeck runs the claude program the person installed, once per Send, on that program's
// own sign-in. The flags and environment follow Infinitary's one-shot settings - no tools, no setting sources, no
// tool servers, no saved session, no auto memory - without the Agent SDK. Packdeck never reads, copies or stores
// a Claude credential: whether the program is signed in is asked of the program itself.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PackdeckError } from "./store.ts";

// The program to start, with any arguments before Packdeck's own, and the environment it would inherit.
export interface ClaudeProgram {
  command: string[];
  env: NodeJS.ProcessEnv;
}

export const CLAUDE_DEFAULT_MODEL = "sonnet";

// Each flag a Send passes. A program whose help lacks one would ignore it or refuse to start, and without
// --tools "" the model would have its built-in tools.
const SEND_FLAGS = ["--print", "--output-format", "--tools", "--setting-sources", "--strict-mcp-config", "--no-session-persistence", "--system-prompt", "--model"];
const CHECK_TIMEOUT_MS = 30_000;
const CHECK_OUTPUT_BYTES = 4 * 1024 * 1024;
const STOP_GRACE_MS = 2_000;

const SIGN_IN = "open Claude Code and sign in there with your Claude account (/login), then try again";
const NOT_FOUND = "Claude Code was not found on this computer; install it, or copy the request instead";

// Every variable that could make claude answer on something other than the person's own Claude plan sign-in: an
// API key or token, another address, a cloud provider, another folder's stored credential, or the simple mode
// that turns the plan sign-in off. An output cap set for the person's own sessions could cut a reply short. The
// variables of an enclosing Claude Code session go too, so a packdeck command run from inside one starts a
// session of its own rather than a child of that one.
const REMOVED_PREFIXES = ["ANTHROPIC_", "AWS_", "CLAUDE_CODE_USE_", "CLAUDE_CODE_OAUTH_", "CLAUDE_CODE_MESSAGING_"];
const REMOVED = new Set([
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLOUD_ML_REGION",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_SIMPLE",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS",
  "CLAUDE_CODE_SSE_PORT",
]);

export function claudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    // Windows names are case-insensitive, so a key spelled in any case is the same variable.
    const upper = name.toUpperCase();
    if (REMOVED.has(upper) || REMOVED_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (upper === "CLAUDE_CODE_DISABLE_AUTO_MEMORY") continue;
    env[name] = value;
  }
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  return env;
}

// The installed claude on the search path, in its own home or in the one Packdeck's claude plugin commands use.
// A home Packdeck sets replaces CLAUDE_CONFIG_DIR in any spelling, since Windows would keep only one of them.
export function installedClaude(env: NodeJS.ProcessEnv, configDir?: string): ClaudeProgram {
  if (!configDir) return { command: ["claude"], env };
  const kept = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "CLAUDE_CONFIG_DIR"));
  return { command: ["claude"], env: { ...kept, CLAUDE_CONFIG_DIR: configDir } };
}

export function claudeArgs(system: string, model: string): string[] {
  return [
    "-p",
    "--output-format", "json",
    "--tools", "",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--no-session-persistence",
    "--model", model,
    "--system-prompt", system,
  ];
}

export interface ClaudeState {
  state: "ready" | "off";
  account: string | null;
  note: string;
}

// Asks the program for its help and its sign-in status. Ready needs every Send flag and a Claude plan sign-in
// with Anthropic as the provider; an API key or a cloud provider is no plan, and there is no paid fallback.
// Aborting the signal ends the check's program and rejects with the signal's reason; the check's own time limit
// leaves the route off instead.
export async function claudeState(program: ClaudeProgram | null | undefined, signal?: AbortSignal): Promise<ClaudeState> {
  const off = (note: string): ClaudeState => ({ state: "off", account: null, note });
  if (!program) return off(NOT_FOUND);
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new PackdeckError(`Claude Code did not answer within ${CHECK_TIMEOUT_MS / 1000} seconds`)), CHECK_TIMEOUT_MS);
  const limits = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  try {
    return await inScratch((cwd) => checkProgram(program, cwd, limits, off));
  } catch (error) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new PackdeckError("Send cancelled");
    if (timeout.signal.aborted) return off((timeout.signal.reason as Error).message);
    if (error instanceof StartFailure) return off(error.notFound ? NOT_FOUND : `Claude Code did not start (${error.code})`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function checkProgram(program: ClaudeProgram, cwd: string, signal: AbortSignal, off: (note: string) => ClaudeState): Promise<ClaudeState> {
  const help = await runProgram(program, ["--help"], { cwd, stdin: "", signal, stdoutLimit: CHECK_OUTPUT_BYTES });
  if (help.code !== 0) return off(`Claude Code did not start (exit code ${help.code})`);
  // A flag counts only where the help defines it, at the start of an option line; the descriptions of other
  // options also name --tools.
  const missing = SEND_FLAGS.filter((flag) => !new RegExp(`^ +(?:-[A-Za-z], |--[A-Za-z-]+, )*${flag}(?=[ ,=<\\[]|$)`, "m").test(help.stdout));
  if (missing.length > 0) return off(`this Claude Code has no ${missing.join(", ")}, which a Send with tools off needs; update Claude Code`);
  const status = await runProgram(program, ["auth", "status", "--json"], { cwd, stdin: "", signal, stdoutLimit: CHECK_OUTPUT_BYTES });
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(status.stdout);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch {
    parsed = null;
  }
  if (!parsed) return off(`Claude Code did not say whether it is signed in (exit code ${status.code})`);
  if (parsed.loggedIn !== true) return off(`Claude Code is not signed in; ${SIGN_IN}`);
  if (parsed.authMethod !== "claude.ai" || (parsed.apiProvider !== undefined && parsed.apiProvider !== "firstParty")) {
    return off(`Claude Code is signed in with ${word(parsed.authMethod) ?? "something"} rather than a Claude plan; Send uses only a Claude plan sign-in, so ${SIGN_IN}`);
  }
  return { state: "ready", account: typeof parsed.email === "string" ? parsed.email : "signed in", note: "Send runs your Claude Code once, with no tools, on its own sign-in" };
}

export interface ClaudeSend {
  system: string;
  request: string;
  model: string;
  maxOutputBytes: number;
  signal: AbortSignal;
}

// Runs one Send and reads claude's JSON result. Aborting the signal ends the program and everything it started,
// and the call settles only once it has exited, so nothing outlives a cancelled Send.
export async function sendWithClaude(program: ClaudeProgram, spec: ClaudeSend): Promise<{ model: string; text: string; usage: Record<string, number> | null }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(spec.model)) throw new PackdeckError("--model needs a Claude model name or alias, such as sonnet");
  spec.signal.throwIfAborted();
  // JSON escaping can at most sextuple the reply (\u0000 for each byte); the rest is claude's own fields.
  const stdoutLimit = spec.maxOutputBytes * 6 + 256 * 1024;
  try {
    const run = await inScratch((cwd) => runProgram(program, claudeArgs(spec.system, spec.model), { cwd, stdin: spec.request, signal: spec.signal, stdoutLimit }));
    return readResult(run, spec);
  } catch (error) {
    if (error instanceof StartFailure) throw new PackdeckError(error.notFound ? "Claude Code was not found on this computer" : `Claude Code did not start (${error.code})`);
    throw error;
  }
}

// An empty folder of its own for each run: nothing beside it for claude to read as a project or settings, and
// nothing left after it. A folder Windows still holds open, such as one a virus scanner is reading, stays: failing
// for it would turn a finished reply, or the reason a Send stopped, into an error about an empty folder.
async function inScratch<T>(work: (cwd: string) => Promise<T>): Promise<T> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-claude-"));
  try {
    return await work(scratch);
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Left for the system's own temporary-folder cleanup.
    }
  }
}

interface Finished {
  code: number | null;
  stdout: string;
  tooLong: boolean;
}

class StartFailure extends Error {
  code: string;
  notFound: boolean;
  constructor(code: string, notFound: boolean) {
    super(`the program did not start (${code})`);
    this.code = code;
    this.notFound = notFound;
  }
}

function runProgram(program: ClaudeProgram, args: string[], options: { cwd: string; stdin: string; signal: AbortSignal; stdoutLimit: number }): Promise<Finished> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    // claude's own diagnostics could repeat what it was sent, so they are not read at all.
    const child = spawn(program.command[0], [...program.command.slice(1), ...args], {
      cwd: options.cwd,
      env: claudeEnv(program.env),
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      // Its own process group on macOS and Linux, so stopping it reaches what it started.
      detached: process.platform !== "win32",
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let tooLong = false;
    let stopping = false;
    let failed: NodeJS.ErrnoException | null = null;
    let settled = false;
    const reason = () => (signal.reason instanceof Error ? signal.reason : new PackdeckError("Send cancelled"));
    const startFailure = (error: NodeJS.ErrnoException) => new StartFailure(error.code ?? "error", error.code === "ENOENT");
    const stop = () => {
      if (stopping || child.exitCode !== null || child.signalCode !== null || !child.pid) return;
      stopping = true;
      stopTree(child.pid, child);
    };
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", stop);
      finish();
    };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failed = error;
      // A program that never started may never close, so its failure settles the run here.
      if (!child.pid) settle(() => reject(signal.aborted ? reason() : startFailure(error)));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > options.stdoutLimit) {
        tooLong = true;
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.on("close", (code) => settle(() => {
      if (signal.aborted) return reject(reason());
      if (failed) return reject(startFailure(failed));
      resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), tooLong });
    }));
    if (signal.aborted) stop();
    child.stdin.end(options.stdin, "utf8");
  });
}

// By full path: a shell such as Git Bash can put another program of the same name ahead of Windows' own on PATH.
function taskkill(): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
}

function stopTree(pid: number, child: ReturnType<typeof spawn>): void {
  if (process.platform === "win32") {
    // taskkill /T reaches every process the program started; once it is done, or failed, the direct kill ends the
    // program itself if it is still there.
    const killer = spawn(taskkill(), ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    const direct = () => child.kill();
    killer.on("error", direct);
    killer.on("exit", direct);
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  // Called off once the program has exited, so it never reaches a later process given the same number.
  const force = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }, STOP_GRACE_MS);
  force.unref();
  child.once("exit", () => clearTimeout(force));
}

function readResult(run: Finished, spec: ClaudeSend): { model: string; text: string; usage: Record<string, number> | null } {
  if (run.tooLong) throw new PackdeckError(`the reply is over ${spec.maxOutputBytes} bytes`);
  let result: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(run.stdout.trim());
    if (value && typeof value === "object" && !Array.isArray(value) && value.type === "result") result = value;
  } catch {
    result = null;
  }
  if (!result) throw new PackdeckError(`Claude Code stopped without an answer (exit code ${run.code})`);
  if (result.is_error === true || result.subtype !== "success" || typeof result.result !== "string") {
    const apiError = word(result.api_error);
    if (apiError === "no_credential" || apiError === "authentication_failed") throw new PackdeckError(`Claude Code is not signed in; ${SIGN_IN}`);
    if (result.api_error_status === 429 || apiError === "rate_limit_error") throw new PackdeckError("Claude says the plan's usage limit is reached");
    // claude reports subtype success on some errors, so that word names none.
    const subtype = result.subtype === "success" ? undefined : word(result.subtype);
    const status = typeof result.api_error_status === "number" ? `status ${result.api_error_status}` : undefined;
    throw new PackdeckError(`Claude Code stopped with an error: ${apiError ?? subtype ?? word(result.terminal_reason) ?? status ?? "unknown"}`);
  }
  if (run.code !== 0) throw new PackdeckError(`Claude Code stopped with exit code ${run.code}`);
  if (result.stop_reason === "max_tokens") throw new PackdeckError("the reply was cut off at Claude's output limit");
  const text = result.result;
  if (Buffer.byteLength(text, "utf8") > spec.maxOutputBytes) throw new PackdeckError(`the reply is over ${spec.maxOutputBytes} bytes`);
  return { model: answeringModel(result.modelUsage) ?? spec.model, text, usage: usageOf(result.usage) };
}

// The model that wrote the most of the answer; claude can use a smaller model for its own bookkeeping.
function answeringModel(modelUsage: unknown): string | null {
  if (!modelUsage || typeof modelUsage !== "object") return null;
  let best: string | null = null;
  let most = -1;
  for (const [name, usage] of Object.entries(modelUsage as Record<string, unknown>)) {
    const output = usage && typeof usage === "object" ? (usage as Record<string, unknown>).outputTokens : undefined;
    const count = typeof output === "number" ? output : 0;
    if (count > most) {
      best = name;
      most = count;
    }
  }
  return best;
}

function usageOf(usage: unknown): Record<string, number> | null {
  if (!usage || typeof usage !== "object") return null;
  const picked: Record<string, number> = {};
  for (const key of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
    const value = (usage as Record<string, unknown>)[key];
    if (typeof value === "number") picked[key] = value;
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

// Only a code-like word is repeated; free text from the program could hold anything.
function word(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : undefined;
}
