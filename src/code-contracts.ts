// What a code route and a link source parser are given and may answer. Neither guest performs anything: each answer
// is checked here, then Packdeck makes the one call itself under the same approval.
import net from "node:net";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { CodeRun, codeViews, Invoke } from "./code-views.ts";
import { assertNoCredential } from "./draft-requests.ts";
import { parseLink, type LinkSource } from "./link-source.ts";
import { checkLink } from "./net-guard.ts";
import { PackdeckError } from "./store.ts";
import type { Choice } from "./view-package.ts";

export type { Invoke } from "./code-views.ts";
type CodePlugins = ReturnType<typeof codeViews>;
export type Purpose = "build" | "fix" | "review" | "mix";

export function packagedWorker(folder: string): () => Promise<Invoke> {
  return async () => {
    const client = await import(pathToFileURL(path.join(folder, "client.mjs")).href)
      .catch(() => { throw new PackdeckError("Code off: the packaged worker is unavailable"); });
    return client.invoke;
  };
}

// The guest learns only which of these a request is, never its prompt's name, text or draft.
export function purposeOf(promptId: string): Purpose {
  if (promptId === "build-skill" || promptId === "build-plugin") return "build";
  if (promptId === "fix-findings") return "fix";
  if (promptId === "security-review" || promptId === "compatibility-review") return "review";
  if (promptId === "mix") return "mix";
  throw new PackdeckError("A code route takes only build, fix, review and mix requests");
}

// A provider may answer as a dated release of the chosen model, and Claude Code resolves a family name to a version.
export function answersAs(chosen: string, answered: string): boolean {
  const name = answered.replace(/\[1m\]$/, "");
  if (name === chosen || (name.startsWith(chosen) && /^-(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(name.slice(chosen.length)))) return true;
  return /^(?:opus|sonnet|haiku|fable)$/.test(chosen) && new RegExp(`^claude-(?:\\d+-)*${chosen}(?:-\\d+)*$`).test(name);
}

// The digest a person's Send or fetch carries: anything shown that changes gives another one.
export function binding(parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
}

export interface RouteChoice extends Choice {
  run: CodeRun;
}

export function chooseRoute(plugins: CodePlugins, id: string, purpose: Purpose, invoke: Invoke, signal: AbortSignal): Promise<RouteChoice> {
  return plugins.run(id, "route", (scope) => {
    const choices = scope.destination as Choice[];
    return { input: { purpose, choices }, state: choices };
  }, invoke, signal, (value, run) => {
    // Only a declared choice, byte for byte, is taken from the guest.
    const chosen = run.state.find((choice) => JSON.stringify(choice) === JSON.stringify(value));
    if (!chosen) throw new PackdeckError("The route answered with a choice its manifest does not declare");
    return { backend: chosen.backend, model: chosen.model, run };
  });
}

// What a parser is given or names goes further than a fetch's address check: the guest reads it, and a person reads
// the destination. checkLink knows only some names a network answers for itself, and an encoded credential passes a
// scan of the encoded text.
function assertDisclosable(url: URL, what: string): void {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!net.isIP(host) && (!host.includes(".") || host.endsWith(".") || host.endsWith(".home.arpa"))) throw new PackdeckError("private and loopback addresses are refused");
  let text = url.href;
  for (;;) {
    assertNoCredential(text, what);
    const decoded = text.replace(/%([0-9a-f]{2})/gi, (_, byte) => String.fromCharCode(parseInt(byte, 16)));
    if (decoded === text) return;
    text = decoded;
  }
}

export function publicLink(value: unknown): string {
  if (typeof value !== "string" || value.length > 2048) throw new PackdeckError("enter a public https link");
  const url = checkLink(value.trim());
  if (url.search || url.hash) throw new PackdeckError("a link for a source parser has no query and no part after #");
  assertDisclosable(url, "the link");
  return url.href;
}

export interface SourceChoice {
  run: CodeRun;
  link: string;
  host: string;
  source: string;
  pin: string | null;
  parsed: LinkSource;
}

// A parser's answer becomes one of Packdeck's own source kinds on the declared host, or nothing.
function sourceAnswer(value: object, host: string): { source: string; pin: string | null; parsed: LinkSource } {
  const refuse = (why: string) => new PackdeckError(`The source parser ${why}`);
  const { source, pin } = value as { source?: unknown; pin?: unknown };
  const keys = Object.keys(value).join();
  if ((keys !== "source" && keys !== "source,pin") || typeof source !== "string" || source.length > 2048 ||
      (pin !== undefined && typeof pin !== "string")) throw refuse("answered with something other than a source and an optional pin");
  if (!source.startsWith("https://")) throw refuse("answered with a source that is not an https link");
  const url = checkLink(source);
  if (url.hostname !== host || url.port || url.search || url.hash) throw refuse(`may name only plain links on ${host}`);
  assertDisclosable(url, "the parser's source");
  const parsed = parseLink(url.href);
  if (parsed.kind === "marketplace" || parsed.kind === "skills-sh") throw refuse("may not name a marketplace or a catalog page");
  if (pin !== undefined) {
    if (parsed.kind === "git" && /^[0-9a-f]{40}$/.test(pin)) parsed.sha = pin;
    else if (parsed.kind === "archive" && /^[0-9a-f]{64}$/.test(pin)) parsed.sha256 = pin;
    else throw refuse("gave a pin that does not fit its source");
  }
  return { source: url.href, pin: pin ?? null, parsed };
}

export function chooseSource(plugins: CodePlugins, id: string, link: string, invoke: Invoke, signal: AbortSignal): Promise<SourceChoice> {
  const checked = publicLink(link);
  return plugins.run(id, "source", () => ({ input: { link: checked }, state: null }), invoke, signal, (value, run) => {
    const host = run.scope.destination as string;
    return { ...sourceAnswer(value, host), link: checked, host, run };
  });
}
