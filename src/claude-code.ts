// The Claude Code route: Packdeck runs the claude program the person installed, once per Send, on that program's
// own sign-in. The flags and environment follow Infinitary's one-shot settings - no tools, no setting sources, no
// tool servers, no saved session, no auto memory - without the Agent SDK. Packdeck never reads, copies or stores
// a Claude credential: whether the program is signed in is asked of the program itself.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { PackdeckError, STOP_CONFIRM_MS, StopNotConfirmed } from "./store.ts";
import type { OnText } from "./types.ts";
import { jobLauncher, launcherEnv, quoteWindowsArgument } from "./engine.ts";

// The program to start, with any arguments before Packdeck's own, and the environment it would inherit.
export interface ClaudeProgram {
  command: string[];
  env: NodeJS.ProcessEnv;
}

export const CLAUDE_DEFAULT_MODEL = "sonnet";

// Each flag a Send passes. A program whose help lacks one would ignore it or refuse to start, and without
// --tools "" the model would have its built-in tools.
const SEND_FLAGS = ["--print", "--output-format", "--tools", "--setting-sources", "--strict-mcp-config", "--no-session-persistence", "--system-prompt", "--model", "--verbose", "--include-partial-messages"];
export const CHECK_TIMEOUT_MS = 30_000;
const CHECK_OUTPUT_BYTES = 4 * 1024 * 1024;
const STOP_GRACE_MS = 2_000;
export { STOP_CONFIRM_MS };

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
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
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
// leaves the route off instead. A check whose stop Packdeck could not confirm rejects with StopNotConfirmed.
export async function claudeState(program: ClaudeProgram | null | undefined, signal?: AbortSignal, dispatch: <T>(start: () => T) => T = (start) => start()): Promise<ClaudeState> {
  const off = (note: string): ClaudeState => ({ state: "off", account: null, note });
  if (!program) return off(NOT_FOUND);
  signal?.throwIfAborted();
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new PackdeckError(`Claude Code did not answer within ${CHECK_TIMEOUT_MS / 1000} seconds`)), CHECK_TIMEOUT_MS);
  const limits = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  try {
    return await inScratch((cwd) => checkProgram(program, cwd, limits, off, dispatch));
  } catch (error) {
    if (error instanceof StopNotConfirmed) throw error;
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new PackdeckError("Send cancelled");
    if (timeout.signal.aborted) return off((timeout.signal.reason as Error).message);
    if (error instanceof StartFailure) return off(error.notFound ? NOT_FOUND : `Claude Code did not start (${error.code})`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function checkProgram(program: ClaudeProgram, cwd: string, signal: AbortSignal, off: (note: string) => ClaudeState, dispatch: <T>(start: () => T) => T): Promise<ClaudeState> {
  const run = (args: string[]) => dispatch(() => runProgram(program, args, { cwd, stdin: "", signal, stdoutLimit: CHECK_OUTPUT_BYTES }));
  const help = await run(["--help"]);
  if (help.code !== 0) return off(`Claude Code did not start (exit code ${help.code})`);
  // A flag counts only where the help defines it, at the start of an option line; the descriptions of other
  // options also name --tools.
  const missing = SEND_FLAGS.filter((flag) => !new RegExp(`^ +(?:-[A-Za-z], |--[A-Za-z-]+, )*${flag}(?=[ ,=<\\[]|$)`, "m").test(help.stdout));
  if (missing.length > 0) return off(`this Claude Code has no ${missing.join(", ")}, which a Send with tools off needs; update Claude Code`);
  // Asked with the same isolation as a Send: otherwise the Claude home's settings could name an API key helper or
  // a cloud provider, and the answer would describe a sign-in the Send never uses.
  const status = await run(["--setting-sources", "", "--strict-mcp-config", "auth", "status", "--json"]);
  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(status.stdout);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value;
  } catch {
    parsed = null;
  }
  if (parsed?.loggedIn === false) return off(`Claude Code is not signed in; ${SIGN_IN}`);
  // Only a complete answer that ended well counts; anything else leaves the route off.
  if (!parsed || status.code !== 0 || parsed.loggedIn !== true) return off(`Claude Code did not say whether it is signed in (exit code ${status.code})`);
  if (parsed.authMethod !== "claude.ai") {
    return off(`Claude Code is signed in with ${word(parsed.authMethod) ?? "something"} rather than a Claude plan; Send uses only a Claude plan sign-in, so ${SIGN_IN}`);
  }
  if (parsed.apiProvider !== "firstParty") {
    return off(`Claude Code did not name Anthropic as its provider (${word(parsed.apiProvider) ?? "none named"}); Send uses only a Claude plan sign-in, so ${SIGN_IN}`);
  }
  return { state: "ready", account: typeof parsed.email === "string" ? parsed.email : "signed in", note: "Send runs your Claude Code once, with no tools, on its own sign-in" };
}

export interface ClaudeSend {
  system: string;
  request: string;
  model: string;
  maxOutputBytes: number;
  signal: AbortSignal;
  dispatch?: <T>(start: () => T) => T;
  onText?: OnText;
}

// Runs one Send and reads claude's JSON result. Aborting the signal ends the program and what it started in its
// job (Windows) or process group (macOS and Linux); the call settles once that is confirmed, or rejects with
// StopNotConfirmed when it cannot be.
export async function sendWithClaude(program: ClaudeProgram, spec: ClaudeSend): Promise<{ model: string; text: string; usage: Record<string, number> | null }> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(spec.model)) throw new PackdeckError("--model needs a Claude model name or alias, such as sonnet");
  spec.signal.throwIfAborted();
  try {
    const stream = claudeStream(spec);
    const run = await inScratch((cwd) => {
      const start = () => runProgram(program, claudeArgs(spec.system, spec.model), { cwd, stdin: spec.request, signal: spec.signal, stdoutLimit: 0, sink: stream });
      return spec.dispatch ? spec.dispatch(start) : start();
    });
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

interface RunOptions {
  cwd: string;
  stdin: string;
  signal: AbortSignal;
  stdoutLimit: number;
  // Reads standard output as it arrives instead of gathering it under stdoutLimit: write says whether the output has
  // gone over what is allowed, end says the same of what was left when the output closed, and text answers with what
  // the run reports as its output.
  sink?: { write(chunk: Buffer): boolean; end(): boolean; text(): string };
}

// Reads claude's stream-json output line by line. A chunk can end inside a line or inside a multi-byte character,
// so bytes go through one decoder and split only at line ends. The reply's bytes are counted as its text deltas
// arrive, so the cap holds against the reply and not against the stream's own envelope, and one line may not pass
// what a reply of that size could take once escaped. Text and thinking deltas are passed on for showing; only the
// result line is kept, and it is the reply that is checked.
function claudeStream(spec: ClaudeSend) {
  const decoder = new StringDecoder("utf8");
  const lineLimit = spec.maxOutputBytes * 6 + 256 * 1024;
  let pending = "";
  let replyBytes = 0;
  let result = "";
  const line = (text: string): boolean => {
    if (text.length > lineLimit) return true;
    let event: Record<string, any> | null = null;
    try {
      event = JSON.parse(text);
    } catch {
      return false;
    }
    if (event?.type === "result") result = text;
    const inner = event?.type === "stream_event" ? event.event : null;
    if (inner?.type !== "content_block_delta") return false;
    if (inner.delta?.type === "text_delta" && typeof inner.delta.text === "string") {
      replyBytes += Buffer.byteLength(inner.delta.text, "utf8");
      if (replyBytes > spec.maxOutputBytes) return true;
      spec.onText?.(inner.delta.text, "reply");
    } else if (inner.delta?.type === "thinking_delta" && typeof inner.delta.thinking === "string") {
      spec.onText?.(inner.delta.thinking, "thinking");
    }
    return false;
  };
  return {
    write(chunk: Buffer): boolean {
      pending += decoder.write(chunk);
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        const done = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (line(done)) return true;
      }
      return pending.length > lineLimit;
    },
    // A last line the program ended without a line break still counts, the cap included.
    end(): boolean {
      pending += decoder.end();
      const over = pending.trim() ? line(pending) : false;
      pending = "";
      return over;
    },
    text: (): string => result,
  };
}

// A run resolves only once claude's job or process group is empty and its output has closed, however it ended:
// claude answering, a cancel, a time limit or too much output; what claude left in it is ended when claude itself
// exits. When either cannot be confirmed in time, the run rejects with StopNotConfirmed instead. A program that
// left the process group on purpose, which only macOS and Linux allow, is beyond Packdeck's reach.
function runProgram(program: ClaudeProgram, args: string[], options: RunOptions): Promise<Finished> {
  if (options.signal.aborted) return Promise.reject(cancelReason(options.signal));
  return process.platform === "win32" ? runInJob(program, args, options) : runInGroup(program, args, options);
}

function cancelReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new PackdeckError("Send cancelled");
}

function unconfirmed(): StopNotConfirmed {
  return new StopNotConfirmed("Packdeck could not confirm that Claude Code and the programs it started have stopped");
}

// Gathers standard output up to its limit, or hands it to the sink, which decides when it is too much; over is
// called once when the output is.
function collect(stream: NodeJS.ReadableStream, options: RunOptions, over: () => void) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  const state = {
    tooLong: false,
    end() {
      if (!state.tooLong && options.sink?.end()) state.tooLong = true;
      return { stdout: options.sink ? options.sink.text() : Buffer.concat(chunks).toString("utf8"), tooLong: state.tooLong };
    },
  };
  stream.on("data", (chunk: Buffer) => {
    if (state.tooLong) return;
    bytes += chunk.length;
    if (options.sink ? options.sink.write(chunk) : bytes > options.stdoutLimit) {
      state.tooLong = true;
      over();
      return;
    }
    if (!options.sink) chunks.push(chunk);
  });
  return state;
}

// Windows: claude runs in a job object through the launcher Packdeck's settings commands use, so it and every
// program it starts can be ended together, and the launcher confirms in its result file that the job is empty.
function runInJob(program: ClaudeProgram, args: string[], options: RunOptions): Promise<Finished> {
  const env = launcherEnv(claudeEnv(program.env));
  const file = windowsProgram(program.command[0], env);
  if (!file) return Promise.reject(new StartFailure("ENOENT", true));
  const line = [file, ...program.command.slice(1), ...args].map(quoteWindowsArgument).join(" ");
  const record = fs.mkdtempSync(path.join(os.tmpdir(), "packdeck-claude-job-"));
  const result = path.join(record, "result");
  const cancel = path.join(record, "cancel");
  const shell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { signal } = options;
  return new Promise<Finished>((resolve, reject) => {
    // claude's own diagnostics could repeat what it was sent, so they are not read at all.
    const launcher = spawn(shell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(jobLauncher, "utf16le").toString("base64")], {
      cwd: options.cwd,
      env: {
        ...env,
        PACKDECK_JOB_LINE: line,
        // No time limit of the launcher's own: the Send's limits reach it through the cancel file.
        PACKDECK_JOB_LIMIT: String(0xfffffffe),
        PACKDECK_JOB_NAME: `Local\\packdeck-claude-${randomUUID()}`,
        PACKDECK_JOB_RESULT: result,
        PACKDECK_JOB_CANCEL: cancel,
        PACKDECK_JOB_END_WITH_COMMAND: "1",
      },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    let stopping = false;
    let settled = false;
    let backstop: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      try {
        fs.writeFileSync(cancel, "");
      } catch {
        launcher.kill();
      }
      // A launcher that never acts on the cancel is ended; its job then ends with it, but unconfirmed.
      backstop = setTimeout(() => launcher.kill(), 2 * STOP_CONFIRM_MS);
    };
    const output = collect(launcher.stdout, options, stop);
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(backstop);
      signal.removeEventListener("abort", stop);
      finish();
    };
    signal.addEventListener("abort", stop, { once: true });
    launcher.on("error", (error: NodeJS.ErrnoException) => {
      // A launcher that never started ran nothing and may never close.
      if (!launcher.pid) settle(() => reject(signal.aborted ? cancelReason(signal) : new StartFailure(error.code ?? "error", false)));
    });
    launcher.on("close", (code) => settle(() => {
      let outcome = "";
      try {
        outcome = fs.readFileSync(result, "utf8");
      } catch {
        outcome = "";
      }
      if (outcome === "not-started") return reject(signal.aborted ? cancelReason(signal) : new StartFailure("not started", false));
      // Only the launcher's written result confirms the job is empty; it writes stopped only after a cancel.
      if (outcome !== "exited" && !(outcome === "stopped" && stopping)) return reject(unconfirmed());
      if (signal.aborted) return reject(cancelReason(signal));
      resolve({ code, ...output.end() });
    }));
    launcher.stdin.on("error", () => undefined);
    launcher.stdin.end(options.stdin, "utf8");
  }).finally(() => {
    try {
      fs.rmSync(record, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Left for the system's own temporary-folder cleanup.
    }
  });
}

// The file Windows would start for a bare name on the search path; only programs, as a .cmd script cannot run in
// the job with its arguments intact.
function windowsProgram(command: string, env: NodeJS.ProcessEnv): string | null {
  const isFile = (file: string) => {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(command) || /[\\/]/.test(command)) return isFile(command) ? path.resolve(command) : null;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const names = /\.(com|exe)$/i.test(command) ? [command] : [`${command}.com`, `${command}.exe`];
  for (const dir of (pathKey ? env[pathKey] ?? "" : "").split(";").filter(Boolean)) {
    for (const name of names) if (isFile(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

// macOS and Linux: claude leads a process group of its own, which every program it starts joins unless it leaves
// on purpose. Once claude exits, or the run is stopped, the group is ended and the run waits until it is empty.
function runInGroup(program: ClaudeProgram, args: string[], options: RunOptions): Promise<Finished> {
  const { signal } = options;
  return new Promise<Finished>((resolve, reject) => {
    const child = spawn(program.command[0], [...program.command.slice(1), ...args], {
      cwd: options.cwd,
      env: claudeEnv(program.env),
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    });
    let ending = false;
    let closed = false;
    let groupGone = false;
    let code: number | null = null;
    let failed: NodeJS.ErrnoException | null = null;
    let settled = false;
    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", endGroup);
      finish();
    };
    // Packdeck stops waiting without claiming anything stopped: it lets go of claude's pipes and process so that
    // Packdeck itself can still exit, and reports that it could not confirm the stop.
    const giveUp = () => settle(() => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
      reject(unconfirmed());
    });
    const finish = () => {
      if (!closed || !groupGone) return;
      settle(() => {
        if (signal.aborted) return reject(cancelReason(signal));
        if (failed) return reject(new StartFailure(failed.code ?? "error", failed.code === "ENOENT"));
        resolve({ code, ...output.end() });
      });
    };
    // Only ESRCH shows the group is gone. It is asked to stop, then killed after the grace time; a group still
    // there after that is reported, not waited on forever.
    function endGroup() {
      if (ending || !child.pid) return;
      ending = true;
      const leader = child.pid;
      const started = Date.now();
      let killed = false;
      const send = (name: NodeJS.Signals | 0): boolean => {
        try {
          process.kill(-leader, name);
          return true;
        } catch (error) {
          const errno = (error as NodeJS.ErrnoException).code;
          if (errno === "ESRCH") return false;
          if (errno === "EPERM") return true;
          throw error;
        }
      };
      const poll = () => {
        try {
          if (!killed && Date.now() - started >= STOP_GRACE_MS) {
            killed = true;
            send("SIGKILL");
          }
          if (!send(0)) {
            groupGone = true;
            // Output still open once the group is gone belongs to a program that left the group, which Packdeck
            // cannot end or see; the run reports that instead of waiting on it.
            if (!closed) {
              setTimeout(() => {
                if (!closed) giveUp();
              }, STOP_CONFIRM_MS).unref();
            }
            return finish();
          }
        } catch {
          return giveUp();
        }
        if (Date.now() - started >= STOP_GRACE_MS + STOP_CONFIRM_MS) return giveUp();
        setTimeout(poll, 50);
      };
      try {
        send("SIGTERM");
      } catch {
        return giveUp();
      }
      poll();
    }
    const output = collect(child.stdout, options, endGroup);
    signal.addEventListener("abort", endGroup, { once: true });
    child.on("error", (error: NodeJS.ErrnoException) => {
      failed = error;
      // A program that never started may never close, so its failure settles the run here.
      if (!child.pid) settle(() => reject(signal.aborted ? cancelReason(signal) : new StartFailure(error.code ?? "error", error.code === "ENOENT")));
    });
    child.on("exit", endGroup);
    child.on("close", (exitCode) => {
      code = exitCode;
      closed = true;
      finish();
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin, "utf8");
  });
}

function readResult(run: Finished, spec: ClaudeSend): { model: string; text: string; usage: Record<string, number> | null } {
  if (run.tooLong) throw new PackdeckError(`the reply is over ${spec.maxOutputBytes} bytes`);
  // The stream's result line is the reply; the events before it are only for showing.
  let result: Record<string, unknown> | null = null;
  for (const line of run.stdout.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (value && typeof value === "object" && !Array.isArray(value) && value.type === "result") result = value;
    } catch {
      continue;
    }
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
