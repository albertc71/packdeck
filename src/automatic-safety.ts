import { randomUUID } from "node:crypto";
import type { PrivateFiles, RouteId } from "./accounts.ts";
import { DEFAULT_MODELS, type Backend, type Runner } from "./ai-runner.ts";
import type { DraftRequest } from "./draft-requests.ts";
import { getPrompt } from "./prompts.ts";
import { parseSecurityReply, reviewReply, REVIEW_REPLY_LIMITS, type AiFinding } from "./replies.ts";

export interface AutomaticSafety {
  status: "reviewed" | "not-run";
  message: string;
  findings: AiFinding[];
}

interface ReviewOptions {
  operation: "import" | "update";
  enabled: () => boolean;
  routeOn: (route: RouteId) => boolean;
  backend: Runner["backend"];
  request: () => DraftRequest;
  audit: () => PrivateFiles;
  dispatch: <T>(start: () => T) => T;
  signal?: AbortSignal;
}

const unavailable = (message: string): AutomaticSafety => ({ status: "not-run", message, findings: [] });
const ROUTES = ["codex", "grok"] as const;

export async function automaticSafety(options: ReviewOptions): Promise<AutomaticSafety | undefined> {
  try { if (!options.enabled()) return undefined; }
  catch { return unavailable("The automatic safety setting could not be read, so nothing was sent."); }
  let backend: Backend | undefined;
  for (const route of ROUTES) {
    try {
      if (!options.routeOn(route)) continue;
      const candidate = options.backend(route);
      if (candidate.route === route) { backend = candidate; break; }
    } catch { /* A missing sign-in is not a Send; try the next eligible connection. */ }
  }
  if (!backend || (backend.route !== "codex" && backend.route !== "grok")) return unavailable("Connect Codex or Grok to run automatic safety checks.");
  const route = backend.route;
  let request: DraftRequest;
  try { request = options.request(); }
  catch { return unavailable("No pack files could be safely shared for automatic review."); }
  if (request.kind !== "security" || request.prompt.id !== "security-review" || request.shared.length === 0) return unavailable("No pack files could be safely shared for automatic review.");
  const system = getPrompt("send");
  const id = `${randomUUID()}.json`;
  const model = DEFAULT_MODELS[route];
  const entry = { kind: "automatic-safety", operation: options.operation, at: Date.now(), route, model, system: system.text, request };
  let audit: PrivateFiles;
  const write = (status: string, usedModel = model) => audit.locked(options.signal, () =>
    audit.write(id, JSON.stringify({ ...entry, status, model: usedModel }), options.signal));
  const permitted = () => {
    options.signal?.throwIfAborted();
    if (!options.enabled() || !options.routeOn(route)) throw new Error("Automatic safety check is off");
  };
  try {
    permitted();
    audit = options.audit();
    await write("requested");
  } catch {
    return unavailable("The automatic safety request could not be recorded, so nothing was sent.");
  }
  const stillCurrent = () => {
    permitted();
    if (options.request().sha256 !== request.sha256) throw new Error("The safety request changed");
  };
  try {
    const answer = await backend.send({
      system: system.text,
      request: request.prompt.text,
      model,
      timeoutMs: 45_000,
      maxOutputBytes: REVIEW_REPLY_LIMITS.replyBytes,
      signal: options.signal,
      dispatch: (start) => options.dispatch(() => {
        stillCurrent();
        permitted();
        return start();
      }),
    });
    stillCurrent();
    const shared = new Set(request.shared.map(({ path }) => path));
    const findings = parseSecurityReply(reviewReply(answer.text), request.prompt.version).findings
      .filter(({ file }) => file === null || shared.has(file));
    try { await write("reviewed", answer.model); }
    catch { return unavailable("The automatic safety result could not be recorded."); }
    return { status: "reviewed", message: "Automatic AI safety check finished. Findings are advisory.", findings };
  } catch {
    if (!options.signal?.aborted) try { await write("not-completed"); } catch { /* The request record already exists. */ }
    return unavailable("The automatic AI safety check did not finish. Built-in checks still apply.");
  }
}
