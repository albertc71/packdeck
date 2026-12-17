import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Socket } from "node:net";
import type { Readable, Writable } from "node:stream";

export interface ReaderCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface DescriptorReader {
  // The reader's lines for one request, or null when it could not answer: it failed, stopped, took longer than the
  // time limit or could not start, or the signal fired first.
  read(request: string, signal?: AbortSignal): Promise<string | null>;
  close(): void;
}

type Waiter = { settle: (output: string | null) => void; timer: NodeJS.Timeout };
type Running = {
  child: ChildProcessByStdio<Writable, Readable, null>;
  waiting: Waiter[];
  lines: string[];
  partial: string;
  idle?: NodeJS.Timeout;
  stopped: boolean;
};

// One long-running program answers request after request, so a caller pays its start once rather than on every
// request. Each request goes to it as one line of base64, never as part of its command line, so no request can be read
// as code. It answers each with its lines, then END, or with FAILED, in the order asked; a request is answered by the
// program at the moment it is read, never from an earlier answer.
//
// The program never keeps the Node process running: it is referenced only while an answer is awaited, so a process
// with nothing else to do exits, and the program then sees its input close and ends too. It is stopped after idleMs
// without a request, and when an answer takes longer than timeoutMs, which fails every request still waiting on it;
// the next request starts it again.
export function descriptorReader(command: () => ReaderCommand, limits: { timeoutMs: number; idleMs: number }): DescriptorReader {
  let running: Running | undefined;

  function stop(state: Running): void {
    if (state.stopped) return;
    state.stopped = true;
    if (running === state) running = undefined;
    clearTimeout(state.idle);
    state.child.kill();
    for (const waiter of state.waiting.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.settle(null);
    }
  }

  // Only an awaited answer may keep the Node process running.
  function hold(state: Running): void {
    clearTimeout(state.idle);
    const handles = [state.child, state.child.stdout as Socket, state.child.stdin as Socket];
    if (state.waiting.length > 0) {
      for (const handle of handles) handle.ref();
      return;
    }
    for (const handle of handles) handle.unref();
    state.idle = setTimeout(() => stop(state), limits.idleMs).unref();
  }

  function receive(state: Running, chunk: string): void {
    const parts = (state.partial + chunk).split("\n");
    state.partial = parts.pop()!;
    for (const part of parts) {
      const line = part.replace(/\r$/, "");
      if (line !== "END" && line !== "FAILED") {
        state.lines.push(line);
        continue;
      }
      const waiter = state.waiting.shift();
      // An answer nobody asked for means the program is out of step with its requests; nothing it says can be trusted.
      if (!waiter) return stop(state);
      clearTimeout(waiter.timer);
      waiter.settle(line === "END" ? state.lines.join("\n") : null);
      state.lines = [];
    }
    if (!state.stopped) hold(state);
  }

  function start(): Running {
    const { file, args, env } = command();
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const state: Running = { child, waiting: [], lines: [], partial: "", stopped: false };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => receive(state, chunk));
    child.on("error", () => stop(state));
    child.on("exit", () => stop(state));
    child.stdin.on("error", () => stop(state));
    return state;
  }

  return {
    read(request, signal) {
      return new Promise((resolve) => {
        if (signal?.aborted) return resolve(null);
        const state = (running ??= start());
        let settled = false;
        const abandon = () => settle(null);
        const settle = (output: string | null) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", abandon);
          resolve(output);
        };
        // A cancelled request stays in line, so the answer the program still gives it goes to no other request.
        state.waiting.push({ settle, timer: setTimeout(() => stop(state), limits.timeoutMs) });
        signal?.addEventListener("abort", abandon, { once: true });
        hold(state);
        state.child.stdin.write(`${Buffer.from(request, "utf8").toString("base64")}\n`);
      });
    },
    close() {
      if (running) stop(running);
    },
  };
}
