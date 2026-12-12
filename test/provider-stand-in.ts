import fs from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Endpoints } from "../src/sign-in.ts";

export const providers = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "providers");

export interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export type Answer = (seen: Seen, response: ServerResponse) => void | Promise<void>;

// Advance only when a poll timer fires. A cancelled sleep must still be cancellable with clearTimeout.
export function grokPollClock(t: TestContext, delays = [1000]) {
  const realTimer = globalThis.setTimeout;
  let wall = Date.now();
  const clock = { now: () => wall, waits: [] as number[], lateBy: 0 };
  const timer = t.mock.method(globalThis, "setTimeout", ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms === undefined || !delays.includes(ms)) return realTimer(callback, ms, ...args);
    clock.waits.push(ms);
    return realTimer(() => {
      wall += ms + clock.lateBy;
      callback(...args);
    }, 0);
  }) as typeof setTimeout);
  return { clock, restore: () => timer.mock.restore() };
}

// A local stand-in for auth.openai.com, chatgpt.com, auth.x.ai and api.x.ai that answers each path with the
// handler a test gives it and keeps every request it saw, so a test can read what Packdeck sent.
export async function providerStandIn(answers: Record<string, Answer>) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    // Each answer closes its connection. The stand-in runs in the test's own process, so a test's synchronous
    // work can hold both sides past the server's idle limit; fetch then reuses a pooled connection the server
    // is closing that moment, and the call fails with ECONNRESET.
    response.setHeader("connection", "close");
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const entry = { method: request.method ?? "", path: url.pathname, headers: request.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const answer = answers[`${entry.method} ${entry.path}`];
      if (!answer) {
        response.writeHead(404, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      void answer(entry, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const endpoints: Endpoints = {
    openaiAuth: base,
    codexResponses: `${base}/backend-api/codex/responses`,
    xaiAuth: base,
    xaiResponses: `${base}/v1/responses`,
  };
  return {
    seen,
    endpoints,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export function json(status: number, body: unknown): Answer {
  return (_seen, response) => {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  };
}

export function stream(file: string): Answer {
  return (_seen, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(fs.readFileSync(path.join(providers, file), "utf8"));
  };
}

// An unsigned token with the claims the providers' tokens carry; Packdeck reads claims and never checks
// signatures, since the provider checks its own token on every call.
export function token(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.c2lnbmF0dXJl`;
}

export function codexAccess(accountId = "4f0c2d1e-9a8b-4c7d-8e6f-5a4b3c2d1e0f", seconds = 864000): string {
  return token({ "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus" }, exp: Math.floor(Date.now() / 1000) + seconds });
}

// The events of the Codex stream codex-mix-reply.sse records, carrying text in three deltas.
export function codexEvents(text: string): string {
  const characters = [...text];
  const third = Math.ceil(characters.length / 3);
  const deltas = [0, 1, 2].map((part) => characters.slice(part * third, (part + 1) * third).join("")).filter(Boolean);
  const event = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const message = { id: "msg_01", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
  return event("response.created", { response: { id: "resp_0a1b2c", object: "response", status: "in_progress", model: "gpt-6.1-terra", output: [], usage: null } })
    + deltas.map((delta) => event("response.output_text.delta", { item_id: "msg_01", output_index: 0, content_index: 0, delta })).join("")
    + event("response.completed", { response: { id: "resp_0a1b2c", object: "response", status: "completed", model: "gpt-6.1-terra", output: [message], usage: { input_tokens: 2048, output_tokens: 512, total_tokens: 2560 } } });
}

export function replying(next: () => string): Answer {
  return (_seen, response) => {
    const text = next();
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(codexEvents(text));
  };
}
