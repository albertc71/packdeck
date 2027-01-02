// Packdeck's own sign-ins for its AI routes, with no sign-in package: the endpoints, client IDs and scopes
// match the ones Pi 1.5.0 (MIT) uses in auth/oauth/openai-codex.js and auth/oauth/xai.js.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { PackdeckError } from "./store.ts";
import type { Account, AccountStore, RouteId } from "./accounts.ts";

export interface Endpoints {
  openaiAuth: string;
  codexResponses: string;
  xaiAuth: string;
  xaiResponses: string;
}

export const PROVIDER_ENDPOINTS: Endpoints = {
  openaiAuth: "https://auth.openai.com",
  codexResponses: "https://chatgpt.com/backend-api/codex/responses",
  xaiAuth: "https://auth.x.ai",
  xaiResponses: "https://api.x.ai/v1/responses",
};

// The Codex program's own client: the Codex backend accepts tokens only from it, and its sign-in draws on the
// person's ChatGPT plan rather than API credit.
export const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CODEX_SCOPE = "openid profile email offline_access";
// The Codex program listens on this port too, and OpenAI accepts only this return address for its client.
export const CODEX_CALLBACK_PORT = 1455;
const CODEX_REDIRECT = `http://localhost:${CODEX_CALLBACK_PORT}/auth/callback`;
const CODEX_CLAIM = "https://api.openai.com/auth";
export const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const XAI_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const SIGN_IN_LIMIT_MS = 15 * 60 * 1000;
const DEFAULT_DEVICE_INTERVAL_S = 5;
const SLOW_DOWN_STEP_MS = 5000;
const XAI_DEFAULT_LIFETIME_S = 3600;

export type SignInEvent =
  | { event: "link"; route: RouteId; url: string; paste: boolean }
  | { event: "port-busy"; route: RouteId; port: number }
  | { event: "device-code"; route: RouteId; url: string; code: string; expiresIn: number }
  | { event: "connected"; route: RouteId; label: string | null };

export interface SignInOptions {
  endpoints?: Endpoints;
  signal?: AbortSignal;
  emit: (event: SignInEvent) => void;
  // Resolves with an address the person pasted from the browser; codex only. Optional: without it only the
  // local return address can finish the sign-in.
  pasted?: (signal: AbortSignal) => Promise<string>;
  callbackPort?: number;
  now?: () => number;
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function jwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload : null;
  } catch {
    return null;
  }
}

export function codexAccountId(access: string): string | null {
  const auth = jwtPayload(access)?.[CODEX_CLAIM] as Record<string, unknown> | undefined;
  const id = auth?.chatgpt_account_id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function emailOf(idToken: unknown): string | undefined {
  const email = jwtPayload(idToken)?.email;
  return typeof email === "string" && email.length > 0 && email.length <= 320 ? email : undefined;
}

// Whoever stops a sign-in or a Send aborts with the error that says why, such as a timeout or a cancel;
// anything waiting on that signal throws that error, so the person reads why it stopped.
export function stopReason(signal: AbortSignal, fallback: string): PackdeckError {
  return signal.reason instanceof PackdeckError ? signal.reason : new PackdeckError(fallback);
}

function aborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw stopReason(signal, "sign-in cancelled");
}

// One token call: a provider that does not answer within this is reported, not waited on.
const TOKEN_CALL_MS = 30_000;
const TOKEN_ANSWER_BYTES = 64 * 1024;

async function postForm(url: string, fields: Record<string, string>, signal: AbortSignal): Promise<{ status: number; ok: boolean; body: Record<string, unknown> }> {
  const limit = AbortSignal.timeout(TOKEN_CALL_MS);
  const both = AbortSignal.any([signal, limit]);
  const host = new URL(url).host;
  const stopped = () => {
    if (signal.aborted) return stopReason(signal, "sign-in cancelled");
    return new PackdeckError(`${host} did not answer within ${TOKEN_CALL_MS / 1000} seconds`);
  };
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
      signal: both,
      redirect: "error",
    });
  } catch (error) {
    if (both.aborted) throw stopped();
    throw new PackdeckError(`cannot reach ${host}: ${(error as Error).message}`);
  }
  let body: Record<string, unknown> = {};
  let text: string;
  try {
    text = await readLimited(response, TOKEN_ANSWER_BYTES);
  } catch (error) {
    if (both.aborted) throw stopped();
    throw error;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.status, ok: response.ok, body };
}

// The first maxBytes of an answer's body; the rest is never read, so a huge or endless answer costs nothing.
export async function readLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).subarray(0, maxBytes).toString("utf8");
}

// The codes Packdeck shows from a provider's answer: OAuth's and device sign-in's (RFC 6749 and 8628), the
// Responses call's error codes and types, its reasons for an incomplete reply and its reply statuses.
const KNOWN_CODES = new Set([
  "invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope",
  "access_denied", "unsupported_response_type", "server_error", "temporarily_unavailable", "authorization_pending",
  "slow_down", "expired_token", "login_required", "consent_required", "interaction_required",
  "rate_limit_exceeded", "insufficient_quota", "usage_limit_reached", "usage_not_included", "context_length_exceeded",
  "invalid_prompt", "invalid_api_key", "model_not_found", "unsupported_model", "server_overloaded",
  "invalid_request_error", "authentication_error", "permission_error", "not_found_error", "rate_limit_error", "api_error", "overloaded_error",
  "max_output_tokens", "content_filter",
  "queued", "in_progress", "incomplete", "failed", "cancelled",
]);

// A provider's error code, such as invalid_grant, and nothing else it sent: free text, or any other value,
// could repeat a token or code from the request, and Packdeck never shows one. Only a code named above passes.
export function errorCode(value: unknown): string | undefined {
  return typeof value === "string" && KNOWN_CODES.has(value) ? value : undefined;
}

function failure(action: string, response: { status: number; body: Record<string, unknown> }): PackdeckError {
  const nested = response.body.error && typeof response.body.error === "object" ? response.body.error as Record<string, unknown> : undefined;
  const code = errorCode(response.body.error) ?? errorCode(nested?.code) ?? errorCode(nested?.type);
  return new PackdeckError(`${action} failed (HTTP ${response.status})${code ? `: ${code}` : ""}`);
}

function codexTokens(body: Record<string, unknown>, now: number, previous?: Account): Account {
  const access = body.access_token;
  const refresh = body.refresh_token ?? previous?.refresh;
  const expiresIn = body.expires_in;
  if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh || typeof expiresIn !== "number" || !(expiresIn > 0)) {
    throw new PackdeckError("ChatGPT answered the sign-in without a usable token");
  }
  const accountId = codexAccountId(access);
  if (!accountId) throw new PackdeckError("the ChatGPT token names no ChatGPT account; sign in with a ChatGPT plan");
  const label = emailOf(body.id_token) ?? previous?.label;
  return {
    route: "codex",
    access,
    refresh,
    expires: now + expiresIn * 1000,
    accountId,
    ...(label ? { label } : {}),
    connectedAt: previous?.connectedAt ?? now,
    ...(previous ? { refreshedAt: now } : {}),
  };
}

function xaiTokens(body: Record<string, unknown>, now: number, previous?: Account): Account {
  const access = body.access_token;
  // xAI may leave the refresh token out of a refresh answer, or send null, when it does not rotate it.
  const refresh = body.refresh_token ?? previous?.refresh;
  const expiresIn = body.expires_in === undefined ? XAI_DEFAULT_LIFETIME_S : body.expires_in;
  if (typeof access !== "string" || !access || typeof refresh !== "string" || !refresh || typeof expiresIn !== "number" || !(expiresIn > 0)) {
    throw new PackdeckError("xAI answered the sign-in without a usable token");
  }
  const label = emailOf(body.id_token) ?? previous?.label;
  return {
    route: "grok",
    access,
    refresh,
    expires: now + expiresIn * 1000,
    ...(label ? { label } : {}),
    connectedAt: previous?.connectedAt ?? now,
    ...(previous ? { refreshedAt: now } : {}),
  };
}

export function parsePastedAddress(input: string): { code: string; state: string } {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new PackdeckError("paste the whole address the browser shows after signing in", "INVALID_USAGE");
  }
  const error = url.searchParams.get("error");
  if (error) throw new PackdeckError(`ChatGPT refused the sign-in${errorCode(error) ? `: ${error}` : ""}`);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) throw new PackdeckError("the pasted address has no sign-in code and state; paste the whole address", "INVALID_USAGE");
  return { code, state };
}

const PAGE = (message: string) => `<!doctype html><meta charset="utf-8"><title>Packdeck</title><body style="font-family:sans-serif;margin:3em"><p>${message}</p></body>`;

// Listens on 127.0.0.1 only. A request without the sign-in's own state gets a refusal and changes nothing,
// so another page on this computer cannot finish the sign-in with a code of its own.
function listen(port: number, state: string): Promise<{ server: Server; code: Promise<string> } | null> {
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const code = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  code.catch(() => undefined);
  let claimed = false;
  const server = createServer((request, response) => {
    const send = (status: number, message: string) => {
      response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      response.end(PAGE(message));
    };
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      return send(400, "Not a sign-in address.");
    }
    if (request.method !== "GET" || url.pathname !== "/auth/callback") return send(404, "Not found.");
    if (url.searchParams.get("state") !== state) return send(400, "This sign-in link does not belong to the running Packdeck sign-in.");
    if (claimed) return send(409, "This sign-in has already been handled.");
    const error = url.searchParams.get("error");
    if (error) {
      claimed = true;
      send(400, "ChatGPT refused the sign-in. You can close this page.");
      return rejectCode(new PackdeckError(`ChatGPT refused the sign-in${errorCode(error) ? `: ${error}` : ""}`));
    }
    const value = url.searchParams.get("code");
    if (!value) return send(400, "The sign-in code is missing.");
    claimed = true;
    // The code is still to be exchanged and saved, either of which can fail, so the page claims only receipt.
    send(200, "Packdeck received the sign-in. Return to Packdeck, which says when the account is connected. You can close this page.");
    resolveCode(value);
  });
  return new Promise((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(error);
    });
    server.listen(port, "127.0.0.1", () => resolve({ server, code }));
  });
}

export async function connectCodex(store: AccountStore, options: SignInOptions): Promise<Account> {
  const endpoints = options.endpoints ?? PROVIDER_ENDPOINTS;
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const outer = options.signal;
  const stop = () => controller.abort(stopReason(outer!, "sign-in cancelled"));
  outer?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => controller.abort(new PackdeckError("sign-in timed out")), SIGN_IN_LIMIT_MS);
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  const state = randomBytes(16).toString("hex");
  const url = new URL("/oauth/authorize", endpoints.openaiAuth);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: CODEX_CLIENT_ID,
    redirect_uri: CODEX_REDIRECT,
    scope: CODEX_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
    originator: "packdeck",
  })) url.searchParams.set(key, value);
  let listener: Awaited<ReturnType<typeof listen>> = null;
  try {
    aborted(outer);
    listener = await listen(options.callbackPort ?? CODEX_CALLBACK_PORT, state);
    if (!listener) options.emit({ event: "port-busy", route: "codex", port: options.callbackPort ?? CODEX_CALLBACK_PORT });
    if (!listener && !options.pasted) throw new PackdeckError(`port ${options.callbackPort ?? CODEX_CALLBACK_PORT} is in use, often by the Codex program; close it or paste the address`);
    options.emit({ event: "link", route: "codex", url: url.toString(), paste: Boolean(options.pasted) });
    const cancelled = new Promise<never>((_resolve, reject) => {
      const fail = () => reject(stopReason(controller.signal, "sign-in cancelled"));
      if (controller.signal.aborted) fail();
      controller.signal.addEventListener("abort", fail, { once: true });
    });
    cancelled.catch(() => undefined);
    const fromPaste = options.pasted
      ? options.pasted(controller.signal).then((input) => {
        const parsed = parsePastedAddress(input);
        if (parsed.state !== state) throw new PackdeckError("the pasted address belongs to another sign-in; paste the address from this one", "INVALID_USAGE");
        return parsed.code;
      })
      : new Promise<string>(() => undefined);
    fromPaste.catch(() => undefined);
    const code = await Promise.race([listener ? listener.code : new Promise<string>(() => undefined), fromPaste, cancelled]);
    const response = await postForm(new URL("/oauth/token", endpoints.openaiAuth).toString(), {
      grant_type: "authorization_code",
      client_id: CODEX_CLIENT_ID,
      code,
      code_verifier: verifier,
      redirect_uri: CODEX_REDIRECT,
    }, controller.signal);
    if (!response.ok) throw failure("ChatGPT sign-in", response);
    const account = codexTokens(response.body, now());
    await store.withLock("codex", controller.signal, async () => store.save(account));
    options.emit({ event: "connected", route: "codex", label: account.label ?? null });
    return account;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
    controller.abort();
    listener?.server.close();
    listener?.server.closeAllConnections();
  }
}

function httpsLink(value: unknown): string {
  if (typeof value !== "string") throw new PackdeckError("xAI answered without a sign-in link");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PackdeckError("xAI answered with a sign-in link that is not an address");
  }
  if (url.protocol !== "https:") throw new PackdeckError("xAI answered with a sign-in link that is not https; Packdeck will not open it");
  return url.href;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(stopReason(signal, "sign-in cancelled"));
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(stopReason(signal, "sign-in cancelled")); };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export async function connectGrok(store: AccountStore, options: SignInOptions): Promise<Account> {
  const endpoints = options.endpoints ?? PROVIDER_ENDPOINTS;
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const outer = options.signal;
  const stop = () => controller.abort(stopReason(outer!, "sign-in cancelled"));
  outer?.addEventListener("abort", stop, { once: true });
  if (outer?.aborted) stop();
  const timer = setTimeout(() => controller.abort(new PackdeckError("sign-in timed out")), SIGN_IN_LIMIT_MS);
  const signal = controller.signal;
  try {
    const started = await postForm(new URL("/oauth2/device/code", endpoints.xaiAuth).toString(), { client_id: XAI_CLIENT_ID, scope: XAI_SCOPE, referrer: "packdeck" }, signal);
    if (!started.ok) throw failure("xAI sign-in", started);
    const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn } = started.body;
    if (typeof deviceCode !== "string" || !deviceCode || typeof userCode !== "string" || !userCode || typeof expiresIn !== "number" || !(expiresIn > 0)) {
      throw new PackdeckError("xAI answered the sign-in without a device code");
    }
    const link = httpsLink(typeof started.body.verification_uri_complete === "string" && started.body.verification_uri_complete ? started.body.verification_uri_complete : started.body.verification_uri);
    options.emit({ event: "device-code", route: "grok", url: link, code: userCode, expiresIn });
    const interval = started.body.interval;
    let waitMs = Math.max(1000, (typeof interval === "number" && interval > 0 ? interval : DEFAULT_DEVICE_INTERVAL_S) * 1000);
    const lifetime = Math.min(expiresIn * 1000, SIGN_IN_LIMIT_MS);
    const wallStart = now();
    const steadyStart = performance.now();
    // The wall clock can step back, as when a time sync corrects it, and the steady clock may stop while the
    // computer sleeps; the code counts as expired once either clock says its lifetime has passed.
    const left = () => lifetime - Math.max(now() - wallStart, performance.now() - steadyStart);
    // RFC 8628: wait a whole interval before every poll, never less, and add five seconds after each slow_down
    // answer; an interval the answer names can only make that wait longer. A poll that would fall after the code expires is not made.
    while (waitMs <= left()) {
      await sleep(waitMs, signal);
      // A timer can fire late, as when the computer sleeps; a poll after the code expired is never made.
      if (left() < 0) break;
      const polled = await postForm(new URL("/oauth2/token", endpoints.xaiAuth).toString(), {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        client_id: XAI_CLIENT_ID,
        device_code: deviceCode,
      }, signal);
      if (polled.ok) {
        const account = xaiTokens(polled.body, now());
        await store.withLock("grok", signal, async () => store.save(account));
        options.emit({ event: "connected", route: "grok", label: account.label ?? null });
        return account;
      }
      const error = polled.body.error;
      if (error === "authorization_pending") continue;
      if (error === "slow_down") {
        const next = polled.body.interval;
        // At least five seconds more each time, and longer when the answer names a longer interval.
        waitMs = Math.max(waitMs + SLOW_DOWN_STEP_MS, typeof next === "number" && next > 0 ? next * 1000 : 0);
        continue;
      }
      if (error === "access_denied" || error === "authorization_denied") throw new PackdeckError("the xAI sign-in was declined");
      if (error === "expired_token") throw new PackdeckError("the xAI sign-in code expired; connect again");
      throw failure("xAI sign-in", polled);
    }
    throw new PackdeckError("the xAI sign-in code expired; connect again");
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", stop);
  }
}

// Shortly before the access token stops working, so it never dies in the middle of a Send.
export const REFRESH_EARLY_MS = 5 * 60 * 1000;

// One refresh per account at a time, across processes: both routes rotate refresh tokens, so two refreshes
// with the same one would leave the loser signed out. The account is read again inside the lock, and a
// caller that waited uses the token the holder already wrote.
export async function freshAccount(store: AccountStore, route: RouteId, options: { endpoints?: Endpoints; signal?: AbortSignal; now?: () => number; dispatch?: <T>(start: () => T) => T } = {}): Promise<Account> {
  const now = options.now ?? Date.now;
  const current = await store.readYielding(route, options.signal);
  if (!current) throw new PackdeckError(`the ${route} route is off: no Packdeck sign-in; run packdeck account connect ${route}`, "REFUSED");
  if (current.expires - now() > REFRESH_EARLY_MS) return current;
  return store.withLock(route, options.signal, async () => {
    const account = await store.readYielding(route, options.signal);
    if (!account) throw new PackdeckError(`no ${route} account is connected; run packdeck account connect ${route}`, "NOT_FOUND");
    if (account.expires - now() > REFRESH_EARLY_MS) return account;
    const endpoints = options.endpoints ?? PROVIDER_ENDPOINTS;
    const signal = options.signal ?? new AbortController().signal;
    // Only the start of the refresh is the caller's to refuse: its approval is not asked again before an answer that
    // arrives is saved, since the old token may no longer work.
    const dispatch = options.dispatch ?? (<T>(start: () => T) => start());
    const response = await dispatch(() => route === "codex"
      ? postForm(new URL("/oauth/token", endpoints.openaiAuth).toString(), { grant_type: "refresh_token", refresh_token: account.refresh, client_id: CODEX_CLIENT_ID }, signal)
      : postForm(new URL("/oauth2/token", endpoints.xaiAuth).toString(), { grant_type: "refresh_token", refresh_token: account.refresh, client_id: XAI_CLIENT_ID }, signal));
    if (!response.ok) {
      const refused = failure(`${route === "codex" ? "ChatGPT" : "xAI"} token refresh`, response);
      throw new PackdeckError(`${refused.message}; run packdeck account connect ${route} again`);
    }
    const refreshed = route === "codex" ? codexTokens(response.body, now(), account) : xaiTokens(response.body, now(), account);
    // The provider has rotated the refresh token; save it even if the Send was cancelled meanwhile.
    await store.saveYielding(refreshed);
    return refreshed;
  });
}
