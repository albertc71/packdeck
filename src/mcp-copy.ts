// Preview and apply copying one installed MCP tool server to another agent.
// Reuses src/mcp-translate.ts as the sole writer and ownership journal manager, so Restore can undo an unedited copy
// (or remove a newly created file) together with Packdeck's other changes.
// Plain env and header values are omitted and named before confirm; any URL path part, unlisted query value, or argument
// that looks like a key is named before confirm when copied as written.
import { createHash } from "node:crypto";
import type { ApplyOptions } from "./apply.ts";
import { setsStartupEnv } from "./checks.ts";
import { hasTokenShape, shownName } from "./doctor.ts";
import { agentName, HARNESSES, reloadLine } from "./harness-registry.ts";
import { loadStashedMcp, readRawInstalledMcpSource, type RawInstalledMcpSource } from "./mcp.ts";
import {
  applyMcpTranslation,
  ENV_NAME,
  previewMcpTranslation,
  reviewTranslationProgram,
  SERVER_NAME,
  TRANSLATION_HARNESSES,
  type ReviewedProgram,
} from "./mcp-translate.ts";
import { PackdeckError } from "./store.ts";
import type { HarnessId, McpTransportKind } from "./types.ts";

type Options = ApplyOptions & { home: string };

const ENV_REF_RE = /^\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;
const OPENCODE_ENV_REF_RE = /^\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;
const DOLLAR_ENV_REF_RE = /^\$([A-Za-z_][A-Za-z0-9_]{0,127})$/;
const BEARER_ENV_REF_RE = /^Bearer\s+(?:\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]{0,127})\}|\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\})$/i;
const BEARER_DOLLAR_REF_RE = /^Bearer\s+\$([A-Za-z_][A-Za-z0-9_]{0,127})$/i;
const KEY_SEGMENT_BEFORE_RE = /^(?:key|keys|token|tokens|secret|secrets|hook|hooks|webhook|webhooks|mcp-key|api-key|auth)$/i;
const HEX_KEY_RE = /^[0-9a-f]{20,}$/i;
const BASE64_PAD_KEY_RE = /^[A-Za-z0-9_+/=-]{12,}={1,2}$/;
const OPAQUE_KEY_RE = /^[A-Za-z0-9_.+/=-]{16,}$/;
const PLUS_OR_SLASH_KEY_RE = /^[A-Za-z0-9_.+/=-]{12,}$/;
const FILE_PATH_RE = /^(?:~?[\\/]|(?:\.\.?[\\/])|[A-Za-z]:[\\/])/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_ENV_VARS = 64;

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export interface McpCopyItem {
  field: string;
  reason?: string;
}

export interface McpCopyTargetSummary {
  harness: HarnessId;
  label: string;
  file: string | null;
  detected: boolean;
  writable: boolean;
  createsFile: boolean;
  reason: string | null;
}

export interface McpCopyPreview {
  source: {
    id: string;
    name: string;
    harnesses: HarnessId[];
    transport: McpTransportKind;
  };
  canCopy: boolean;
  refusal: string | null;
  targetHarness: HarnessId | null;
  targets: McpCopyTargetSummary[];
  referencedEnvVars: string[];
  valuesLeftOut: McpCopyItem[];
  settingsNotCopied: McpCopyItem[];
  copiedAsWritten: McpCopyItem[];
  write: {
    harness: HarnessId;
    label: string;
    file: string;
    createsFile: boolean;
    added: string;
    reload: string | null;
  } | null;
  previewHash: string | null;
}

export interface McpCopyApplyResult {
  name: string;
  targetHarness: HarnessId;
  label: string;
  file: string;
  createsFile: boolean;
  reload: string | null;
}

function unsupportedReason(key: string): string {
  switch (key) {
    case "cwd":
      return "Starting folder";
    case "timeout":
    case "startup_timeout_sec":
    case "tool_timeout_sec":
      return "Timeout";
    case "disabled":
    case "enabled":
      return "Off/on state (the copy starts on)";
    case "enabled_tools":
    case "disabled_tools":
    case "autoApprove":
    case "alwaysAllow":
      return "Allowed or blocked tools";
    case "oauth":
      return "Sign-in settings";
    default:
      return "Not supported in this copy";
  }
}

function plainSkipReason(reason: string): string {
  switch (reason) {
    case "not detected":
      return "Not installed on this computer";
    case "paused in Packdeck":
      return "Paused in Packdeck";
    case "no documented environment reference for this entry":
      return "This agent has no way to read environment variables here, so Packdeck will not copy this server there";
    case "a same-name server is stashed":
      return "A server with this name is switched off in Packdeck";
    case "the journal already owns this name":
      return "Packdeck already copied a server with this name here";
    case "a same-name server is already configured in another settings file":
      return "A server with this name is already in another settings file for this agent";
    case "a same-name server is already configured or the container is defined inline":
      return "A server with this name is already set up here, or its list cannot be edited safely";
    default:
      return reason.replace(/\.+$/, "");
  }
}

function plainRefusal(message: string): string {
  const runner = /it starts through the package runner ([^,]+), which downloads code each time/i.exec(message);
  if (runner) {
    return `This server starts through the package runner ${runner[1]}, which downloads code each time. Turn on package runners in Settings first, or use an installed program.`;
  }
  const runnerEnv = /it sets environment variables that redirect the package runner ([^,]+)/i.exec(message);
  if (runnerEnv) {
    return `This server sets variables that redirect the package runner ${runnerEnv[1]}, so Packdeck cannot copy it safely.`;
  }
  const notInPack = /it runs (\S+) with code that is not a file in the pack/i.exec(message);
  if (notInPack) {
    return `This server runs ${notInPack[1]} with a script or option instead of an installed program, so it cannot be copied here. Add it as a pack instead.`;
  }
  if (/it starts through a shell or script Packdeck cannot read/i.test(message)) {
    return "This server starts through a shell or script Packdeck cannot verify, so it cannot be copied here.";
  }
  const wrongRunner = /it starts (\S+), which is (.+), not the package runner (\S+)/i.exec(message);
  if (wrongRunner) {
    return `This server starts ${wrongRunner[1]}, which points to ${wrongRunner[2]} instead of ${wrongRunner[3]}, so Packdeck cannot copy it safely.`;
  }
  if (/the standalone translator only starts a native executable/i.test(message)) {
    return "This copy works only for installed programs. Add script-based servers as a pack instead.";
  }
  if (/the MCP spec needs a valid server name/i.test(message)) {
    return "This server name cannot be copied. Use a letter or underscore followed by up to 63 letters, digits, underscores, or hyphens.";
  }
  if (/http needs an HTTPS URL/i.test(message)) {
    return "Use an HTTPS web address without a username, password, fragment, or key parameter (plain HTTP works only for a local server without sign-in).";
  }
  if (/stdio arguments must be plain text/i.test(message)) {
    return "The arguments contain a sign-in value or substitution and cannot be copied.";
  }
  if (/stdio needs one installed program/i.test(message)) {
    return "The command must name one installed program without substitutions.";
  }
  if (/envVars must list unique/i.test(message)) {
    return "The environment variable list contains a startup or duplicate name that cannot be copied.";
  }
  if (/bearerTokenEnvVar must name/i.test(message)) {
    return "The bearer sign-in variable must be a plain environment variable name.";
  }
  return message;
}

function looksLikeCopiedKey(value: string, allowSlash = true): boolean {
  if (hasTokenShape(value)) return true;
  if (HEX_KEY_RE.test(value)) return true;
  if (!allowSlash && FILE_PATH_RE.test(value) && !value.includes("+") && !value.endsWith("=")) return false;
  if (BASE64_PAD_KEY_RE.test(value) && /[A-Za-z]/.test(value)) return true;
  if (PLUS_OR_SLASH_KEY_RE.test(value) && /[A-Za-z]/.test(value) && /[+/]/.test(value)) return true;
  if (OPAQUE_KEY_RE.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value)) return true;
  return false;
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function findUrlCopiedKeys(rawUrl: string, prefix = ""): McpCopyItem[] {
  const items: McpCopyItem[] = [];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return items;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  segments.forEach((rawSegment, index) => {
    const seg = safeDecodeSegment(rawSegment);
    const prev = index > 0 ? safeDecodeSegment(segments[index - 1]) : "";
    if (looksLikeCopiedKey(seg, true) || (KEY_SEGMENT_BEFORE_RE.test(prev) && seg.length >= 8) || (prev === "s" && seg.length >= 12)) {
      items.push({ field: prefix ? `${prefix} address path part ${index + 1}` : `Address path part ${index + 1}` });
    }
  });
  for (const [key, value] of parsed.searchParams.entries()) {
    if (looksLikeCopiedKey(value, true)) {
      items.push({ field: prefix ? `${prefix} address parameter ?${shownName(key)}` : `Address parameter ?${shownName(key)}` });
    }
  }
  return items;
}

function findArgCopiedKeys(args: string[]): McpCopyItem[] {
  const items: McpCopyItem[] = [];
  args.forEach((arg, index) => {
    const eqAt = arg.indexOf("=");
    const flagEq = arg.startsWith("-") && eqAt > 1 && eqAt < arg.length - 1;
    const nameEq = eqAt > 0 && eqAt < arg.length - 1 && /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(arg.slice(0, eqAt)) && !arg.slice(eqAt + 1).startsWith("=");
    if (flagEq || nameEq) {
      const left = arg.slice(0, eqAt);
      const right = arg.slice(eqAt + 1);
      const label = `Argument ${index + 1} (${shownName(left)})`;
      if (right.includes("://")) items.push(...findUrlCopiedKeys(right, label));
      else if (looksLikeCopiedKey(right, false)) items.push({ field: label });
      return;
    }
    if (arg.includes("://")) {
      items.push(...findUrlCopiedKeys(arg, `Argument ${index + 1}`));
      return;
    }
    if (looksLikeCopiedKey(arg, false)) {
      const prev = index > 0 ? args[index - 1] : "";
      const flag = prev.startsWith("-") && !prev.includes("=") ? ` after ${shownName(prev)}` : "";
      items.push({ field: `Argument ${index + 1}${flag}` });
    }
  });
  return items;
}

function extractEnvRef(value: unknown, allowDollar: boolean): string | null {
  if (typeof value !== "string") return null;
  const braced = ENV_REF_RE.exec(value);
  if (braced) return braced[1];
  const opencode = OPENCODE_ENV_REF_RE.exec(value);
  if (opencode) return opencode[1];
  if (allowDollar) {
    const dollar = DOLLAR_ENV_REF_RE.exec(value);
    if (dollar) return dollar[1];
  }
  return null;
}

function extractBearerRef(value: unknown, allowDollar: boolean): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = BEARER_ENV_REF_RE.exec(trimmed);
  if (match) return match[1] ?? match[2] ?? null;
  if (allowDollar) {
    const dollar = BEARER_DOLLAR_REF_RE.exec(trimmed);
    if (dollar) return dollar[1];
  }
  return null;
}

function detectSourceTransport(entry: Record<string, unknown>, opencodeStyle: boolean): McpTransportKind {
  const rawType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  if (rawType === "sse") return "sse";
  if (rawType === "http" || rawType === "streamable-http" || rawType === "streamable_http" || rawType === "remote") return "http";
  if (rawType === "stdio" || rawType === "local") return "stdio";
  const url = ["url", "serverUrl", "httpUrl"].map((key) => entry[key]).find((v): v is string => typeof v === "string");
  if (url) return /\/sse(?:[/?#]|$)/i.test(url) ? "sse" : "http";
  if (typeof entry.command === "string" || (opencodeStyle && Array.isArray(entry.command))) return "stdio";
  return "unknown";
}

function reloadForHarness(harness: HarnessId): string | null {
  const spec = HARNESSES.find((entry) => entry.id === harness);
  return spec ? reloadLine(spec) : null;
}

function candidateHarnesses(source: RawInstalledMcpSource): HarnessId[] {
  return TRANSLATION_HARNESSES.filter((h) => !source.harnesses.includes(h));
}

interface ExtractedSpec {
  transport: McpTransportKind;
  specBytes: Buffer | null;
  refusal: string | null;
  referencedEnvVars: string[];
  valuesLeftOut: McpCopyItem[];
  settingsNotCopied: McpCopyItem[];
  copiedAsWritten: McpCopyItem[];
}

function collectExtraFields(
  rawEntry: Record<string, unknown>,
  consumed: Set<string>,
  settingsNotCopied: McpCopyItem[],
  valuesLeftOut: McpCopyItem[],
): void {
  for (const key of Object.keys(rawEntry).sort()) {
    if (consumed.has(key)) continue;
    if (key === "env_http_headers") {
      const value = rawEntry[key];
      if (isRecord(value) && Object.keys(value).length > 0) {
        for (const hKey of Object.keys(value).sort()) {
          settingsNotCopied.push({
            field: `env_http_headers.${shownName(hKey)}`,
            reason: "Header read from a variable",
          });
        }
      } else {
        settingsNotCopied.push({ field: "env_http_headers", reason: "Header read from a variable" });
      }
      continue;
    }
    if (key === "env" || key === "environment") {
      const value = rawEntry[key];
      if (isRecord(value)) {
        for (const eKey of Object.keys(value).sort()) {
          valuesLeftOut.push({ field: `${key}.${shownName(eKey)}`, reason: "Not used on a remote server" });
        }
      } else {
        valuesLeftOut.push({ field: key, reason: "Not used on a remote server" });
      }
      continue;
    }
    if (key === "env_vars") {
      const value = rawEntry[key];
      if (Array.isArray(value) && value.length > 0) {
        for (const item of value) {
          const name = typeof item === "string" ? shownName(item) : "(entry)";
          settingsNotCopied.push({
            field: `env_vars.${name}`,
            reason: "Environment variable list not used on a remote server",
          });
        }
      } else {
        settingsNotCopied.push({ field: "env_vars", reason: "Environment variable list not used on a remote server" });
      }
      continue;
    }
    if (key === "headers" || key === "http_headers") {
      const value = rawEntry[key];
      if (isRecord(value)) {
        for (const hKey of Object.keys(value).sort()) {
          valuesLeftOut.push({ field: `${key}.${shownName(hKey)}`, reason: "Not used on a local server" });
        }
      } else {
        valuesLeftOut.push({ field: key, reason: "Not used on a local server" });
      }
      continue;
    }
    if (key === "bearer_token_env_var") {
      settingsNotCopied.push({ field: "bearer_token_env_var", reason: "Bearer variable not used on a local server" });
      continue;
    }
    settingsNotCopied.push({ field: shownName(key), reason: unsupportedReason(key) });
  }
}

function extractSpec(source: RawInstalledMcpSource): ExtractedSpec {
  const { rawEntry, name, opencodeStyle } = source;
  const allowDollar = source.harnesses.includes("gemini-cli");
  const transport = detectSourceTransport(rawEntry, opencodeStyle);
  const referencedEnvVars: string[] = [];
  const valuesLeftOut: McpCopyItem[] = [];
  const settingsNotCopied: McpCopyItem[] = [];
  const copiedAsWritten: McpCopyItem[] = [];
  const refuse = (refusal: string, kind: McpTransportKind = transport): ExtractedSpec => ({
    transport: kind,
    specBytes: null,
    refusal,
    referencedEnvVars,
    valuesLeftOut,
    settingsNotCopied,
    copiedAsWritten,
  });

  if (!SERVER_NAME.test(name) || Object.hasOwn(Object.prototype, name)) {
    return refuse(plainRefusal("the MCP spec needs a valid server name"));
  }

  const rawType = typeof rawEntry.type === "string" ? rawEntry.type.toLowerCase() : "";
  if (rawType === "sse" || transport === "sse") {
    collectExtraFields(rawEntry, new Set(["type", "url", "serverUrl", "httpUrl"]), settingsNotCopied, valuesLeftOut);
    return refuse("Legacy event-stream servers cannot be copied here. Use an HTTPS web address if the server offers one.", "sse");
  }

  const urlFields = (["url", "serverUrl", "httpUrl"] as const).filter((k) => rawEntry[k] !== undefined);
  const hasCommand = rawEntry.command !== undefined;
  if (urlFields.length > 0 && hasCommand) {
    return refuse("This server lists both a command and a web address, so Packdeck cannot copy it safely.");
  }

  if (urlFields.length > 0) {
    const consumed = new Set<string>(["type", ...urlFields, "headers", "http_headers", "bearer_token_env_var"]);
    const urlValues = urlFields.map((k) => rawEntry[k]);
    if (!urlValues.every((v): v is string => typeof v === "string") || new Set(urlValues).size > 1) {
      collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
      return refuse("This server has missing or conflicting web addresses, so Packdeck cannot copy it safely.", "http");
    }

    const rawUrl = urlValues[0];
    let bearerTokenEnvVar: string | undefined;
    if (rawEntry.bearer_token_env_var !== undefined) {
      if (typeof rawEntry.bearer_token_env_var === "string" && ENV_NAME.test(rawEntry.bearer_token_env_var)) {
        bearerTokenEnvVar = rawEntry.bearer_token_env_var;
        referencedEnvVars.push(bearerTokenEnvVar);
      } else {
        valuesLeftOut.push({ field: "bearer_token_env_var", reason: "Not a plain variable name" });
      }
    }

    for (const hField of ["headers", "http_headers"] as const) {
      const container = rawEntry[hField];
      if (container === undefined) continue;
      if (!isRecord(container)) {
        valuesLeftOut.push({ field: hField, reason: "Unreadable header settings" });
        continue;
      }
      for (const hKey of Object.keys(container).sort()) {
        const label = `${hField}.${shownName(hKey)}`;
        const hVal = container[hKey];
        if (hKey.toLowerCase() === "authorization") {
          const ref = extractBearerRef(hVal, allowDollar);
          if (ref) {
            if (!bearerTokenEnvVar) {
              bearerTokenEnvVar = ref;
              referencedEnvVars.push(ref);
            } else if (bearerTokenEnvVar !== ref) {
              valuesLeftOut.push({ field: label, reason: "Conflicts with bearer variable" });
            }
          } else {
            valuesLeftOut.push({ field: label, reason: "Plain sign-in value" });
          }
        } else {
          valuesLeftOut.push({ field: label, reason: "Custom header" });
        }
      }
    }

    collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
    copiedAsWritten.push(...findUrlCopiedKeys(rawUrl));

    const spec = {
      name,
      transport: "http" as const,
      url: rawUrl,
      ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
    };
    return {
      transport: "http",
      specBytes: Buffer.from(JSON.stringify(spec)),
      refusal: null,
      referencedEnvVars,
      valuesLeftOut,
      settingsNotCopied,
      copiedAsWritten,
    };
  }

  if (hasCommand) {
    const consumed = new Set<string>(["type", "command", "args", "env", "environment", "env_vars"]);
    let command: string;
    let args: string[];
    if (opencodeStyle && Array.isArray(rawEntry.command)) {
      if (rawEntry.command.length === 0 || !rawEntry.command.every((v): v is string => typeof v === "string")) {
        collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
        return refuse("This server has an invalid command list, so Packdeck cannot copy it safely.", "stdio");
      }
      command = rawEntry.command[0];
      args = rawEntry.command.slice(1);
      if (rawEntry.args !== undefined) {
        settingsNotCopied.push({ field: "args", reason: "Separate arguments ignored because command is already a list" });
      }
    } else if (typeof rawEntry.command === "string") {
      command = rawEntry.command;
      if (rawEntry.args === undefined) args = [];
      else if (Array.isArray(rawEntry.args) && rawEntry.args.every((v): v is string => typeof v === "string")) args = rawEntry.args;
      else {
        collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
        return refuse("This server has invalid arguments, so Packdeck cannot copy it safely.", "stdio");
      }
    } else {
      collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
      return refuse("This server has an invalid command, so Packdeck cannot copy it safely.", "stdio");
    }

    const envVars: string[] = [];
    const seenUpper = new Set<string>();
    const addEnvRef = (key: string, fieldPrefix: string) => {
      if (setsStartupEnv({ [key]: "" })) {
        settingsNotCopied.push({ field: `${fieldPrefix}.${shownName(key)}`, reason: "Startup variable blocked by Packdeck" });
        return;
      }
      if (seenUpper.has(key.toUpperCase())) {
        settingsNotCopied.push({ field: `${fieldPrefix}.${shownName(key)}`, reason: "Duplicate variable name" });
        return;
      }
      if (envVars.length >= MAX_ENV_VARS) {
        settingsNotCopied.push({ field: `${fieldPrefix}.${shownName(key)}`, reason: `Over the ${MAX_ENV_VARS}-variable limit` });
        return;
      }
      seenUpper.add(key.toUpperCase());
      envVars.push(key);
      referencedEnvVars.push(key);
    };

    for (const envField of ["env", "environment"] as const) {
      const container = rawEntry[envField];
      if (container === undefined) continue;
      if (!isRecord(container)) {
        valuesLeftOut.push({ field: envField, reason: "Unreadable environment settings" });
        continue;
      }
      for (const eKey of Object.keys(container).sort()) {
        const field = `${envField}.${shownName(eKey)}`;
        if (!ENV_NAME.test(eKey)) {
          valuesLeftOut.push({ field, reason: "Not a plain variable name" });
          continue;
        }
        const ref = extractEnvRef(container[eKey], allowDollar);
        if (ref === eKey) {
          addEnvRef(eKey, envField);
        } else if (ref !== null) {
          valuesLeftOut.push({ field, reason: "Points to another variable" });
        } else {
          valuesLeftOut.push({ field, reason: "Plain value" });
        }
      }
    }

    if (rawEntry.env_vars !== undefined) {
      if (!Array.isArray(rawEntry.env_vars)) {
        settingsNotCopied.push({ field: "env_vars", reason: "Unreadable variable list" });
      } else {
        for (const item of rawEntry.env_vars) {
          if (typeof item !== "string" || !ENV_NAME.test(item)) {
            const label = typeof item === "string" ? `env_vars.${shownName(item)}` : "env_vars.(entry)";
            valuesLeftOut.push({ field: label, reason: "Not a plain variable name" });
            continue;
          }
          addEnvRef(item, "env_vars");
        }
      }
    }

    collectExtraFields(rawEntry, consumed, settingsNotCopied, valuesLeftOut);
    copiedAsWritten.push(...findArgCopiedKeys(args));

    const spec = {
      name,
      transport: "stdio" as const,
      command,
      args,
      envVars,
    };
    return {
      transport: "stdio",
      specBytes: Buffer.from(JSON.stringify(spec)),
      refusal: null,
      referencedEnvVars,
      valuesLeftOut,
      settingsNotCopied,
      copiedAsWritten,
    };
  }

  collectExtraFields(rawEntry, new Set(["type"]), settingsNotCopied, valuesLeftOut);
  return refuse("This server has neither a command nor a web address, so Packdeck cannot copy it.", "unknown");
}

function loadSourceOrThrow(id: string, options: Options): RawInstalledMcpSource {
  if (typeof id !== "string" || !id) throw new PackdeckError("Choose an installed tool server to copy.");
  const stashed = loadStashedMcp(options.home).find((item) => item.id === id && item.action === "stash");
  if (stashed) throw new PackdeckError("Switch this tool server on before copying it to another agent.");
  const source = readRawInstalledMcpSource(options.homes, id);
  if (!source) throw new PackdeckError("Only installed tool servers can be copied to another agent.");
  return source;
}

function refusedPreview(
  source: McpCopyPreview["source"],
  candidates: HarnessId[],
  targetHarness: HarnessId | undefined,
  extracted: ExtractedSpec,
  refusal: string,
): { preview: McpCopyPreview; specBytes: null; translationSha256: null; reviewedProgram: null } {
  const picked = targetHarness && candidates.includes(targetHarness) ? targetHarness : candidates[0] ?? null;
  return {
    preview: {
      source,
      canCopy: false,
      refusal,
      targetHarness: picked,
      targets: candidates.map((h) => ({
        harness: h,
        label: agentName(h),
        file: null,
        detected: false,
        writable: false,
        createsFile: false,
        reason: refusal,
      })),
      referencedEnvVars: extracted.referencedEnvVars,
      valuesLeftOut: extracted.valuesLeftOut,
      settingsNotCopied: extracted.settingsNotCopied,
      copiedAsWritten: extracted.copiedAsWritten,
      write: null,
      previewHash: null,
    },
    specBytes: null,
    translationSha256: null,
    reviewedProgram: null,
  };
}

function computePreview(
  source: RawInstalledMcpSource,
  targetHarness: HarnessId | undefined,
  options: Options,
  onlyTarget = false,
): {
  preview: McpCopyPreview;
  specBytes: Buffer | null;
  translationSha256: string | null;
  reviewedProgram: ReviewedProgram | null;
} {
  const extracted = extractSpec(source);
  const candidates = candidateHarnesses(source);
  const baseSource: McpCopyPreview["source"] = {
    id: source.id,
    name: source.name,
    harnesses: source.harnesses,
    transport: extracted.transport,
  };

  if (extracted.refusal || !extracted.specBytes) {
    return refusedPreview(baseSource, candidates, targetHarness, extracted, extracted.refusal ?? "This server cannot be copied.");
  }

  if (targetHarness !== undefined && !candidates.includes(targetHarness)) {
    throw new PackdeckError(`"${targetHarness}" is not a valid copy destination for this tool server.`);
  }

  let reviewedProgram: ReviewedProgram | null = null;
  try {
    reviewedProgram = reviewTranslationProgram(extracted.specBytes, options);
  } catch (error) {
    const message = plainRefusal(error instanceof Error ? error.message : String(error));
    return refusedPreview(baseSource, candidates, targetHarness, extracted, message);
  }

  const checkTargets = onlyTarget && targetHarness ? [targetHarness] : candidates;
  const targetSummaries: McpCopyTargetSummary[] = [];
  const translations = new Map<HarnessId, ReturnType<typeof previewMcpTranslation>>();
  let globalRefusal: string | null = null;

  for (const h of checkTargets) {
    try {
      const translated = previewMcpTranslation(extracted.specBytes, options, [h], reviewedProgram);
      translations.set(h, translated);
      const write = translated.writes[0];
      const skip = translated.skipped[0];
      targetSummaries.push({
        harness: h,
        label: agentName(h),
        file: write?.file ?? null,
        detected: skip?.reason !== "not detected",
        writable: Boolean(write),
        createsFile: Boolean(write?.createsFile),
        reason: write ? null : plainSkipReason(skip?.reason ?? "cannot copy to this agent"),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(`${h}: `)) {
        globalRefusal = plainRefusal(message);
        break;
      }
      targetSummaries.push({
        harness: h,
        label: agentName(h),
        file: null,
        detected: true,
        writable: false,
        createsFile: false,
        reason: plainRefusal(message.slice(`${h}: `.length)),
      });
    }
  }

  if (globalRefusal) {
    return refusedPreview(baseSource, candidates, targetHarness, extracted, globalRefusal);
  }

  const picked = targetHarness
    ?? targetSummaries.find((t) => t.writable)?.harness
    ?? targetSummaries.find((t) => t.detected)?.harness
    ?? null;

  const chosen = picked ? translations.get(picked) : undefined;
  const chosenWrite = chosen?.writes[0] ?? null;
  const previewHash = picked && chosen && chosenWrite
    ? digest(JSON.stringify({
        sourceId: source.id,
        sourceFile: source.file,
        sourceEntrySha256: source.entrySha256,
        targetHarness: picked,
        translationSha256: chosen.sha256,
        specSha256: chosen.specSha256,
        referencedEnvVars: extracted.referencedEnvVars,
        valuesLeftOut: extracted.valuesLeftOut,
        settingsNotCopied: extracted.settingsNotCopied,
        copiedAsWritten: extracted.copiedAsWritten,
      }))
    : null;

  return {
    preview: {
      source: baseSource,
      canCopy: Boolean(chosenWrite),
      refusal: null,
      targetHarness: picked,
      targets: targetSummaries,
      referencedEnvVars: extracted.referencedEnvVars,
      valuesLeftOut: extracted.valuesLeftOut,
      settingsNotCopied: extracted.settingsNotCopied,
      copiedAsWritten: extracted.copiedAsWritten,
      write: chosenWrite && picked ? {
        harness: picked,
        label: agentName(picked),
        file: chosenWrite.file,
        createsFile: chosenWrite.createsFile,
        added: chosenWrite.added,
        reload: reloadForHarness(picked),
      } : null,
      previewHash,
    },
    specBytes: extracted.specBytes,
    translationSha256: chosen?.sha256 ?? null,
    reviewedProgram,
  };
}

export function previewMcpCopy(id: string, targetHarness: HarnessId | undefined, options: Options): McpCopyPreview {
  const source = loadSourceOrThrow(id, options);
  return computePreview(source, targetHarness, options, false).preview;
}

export function applyMcpCopy(id: string, targetHarness: HarnessId, previewHash: string, options: Options): McpCopyApplyResult {
  if (!SHA256_RE.test(previewHash)) {
    throw new PackdeckError("Confirming a tool server copy requires the exact 64-character preview hash.");
  }
  const source = loadSourceOrThrow(id, options);
  const { preview, specBytes, translationSha256, reviewedProgram } = computePreview(source, targetHarness, options, true);
  if (preview.refusal) throw new PackdeckError(preview.refusal);
  if (!preview.canCopy || !preview.write || !specBytes || !translationSha256) {
    const why = preview.targets.find((t) => t.harness === targetHarness)?.reason ?? "this destination is not writable";
    throw new PackdeckError(`Cannot copy ${source.name} to ${agentName(targetHarness)}: ${why}`);
  }
  if (preview.previewHash !== previewHash) {
    throw new PackdeckError("The source server or destination settings changed since you previewed this copy. Review the updated preview and confirm again.");
  }
  applyMcpTranslation(specBytes, translationSha256, options, [targetHarness], reviewedProgram);
  return {
    name: source.name,
    targetHarness,
    label: preview.write.label,
    file: preview.write.file,
    createsFile: preview.write.createsFile,
    reload: preview.write.reload,
  };
}
