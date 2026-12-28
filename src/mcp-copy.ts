// Preview and apply copying one installed MCP tool server to another agent, reusing src/mcp-translate.ts
// as the sole writer and ownership-journal manager so Restore undoes every copy byte for byte.
// Raw source secret values never leave this module: literal env/header values are omitted and named before confirm.
import { createHash } from "node:crypto";
import type { ApplyOptions } from "./apply.ts";
import { setsStartupEnv } from "./checks.ts";
import { agentName, HARNESSES, reloadLine } from "./harness-registry.ts";
import { loadStashedMcp, mcpArgsHideValues, readRawInstalledMcpSource, redactMcpUrl, type RawInstalledMcpSource } from "./mcp.ts";
import { applyMcpTranslation, previewMcpTranslation, TRANSLATION_HARNESSES } from "./mcp-translate.ts";
import { PackdeckError } from "./store.ts";
import type { HarnessId, McpTransportKind } from "./types.ts";

type Options = ApplyOptions & { home: string };

const SERVER_NAME = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}${}`]|%[A-Za-z_]\w*%/u;
const SECRET_ARG = /(?:^(?:bearer\s|--?headers?(?:=|$))|\b(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]{12}|xox[baprs]-|AKIA[A-Z0-9]{16}))/i;
const SAFE_FIELD_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SECRET_KEY_LIKE = /^(?:gh[pousr]_|github_pat_|sk-[a-z0-9_-]{12}|xox[baprs]-|AKIA[A-Z0-9]{16})/i;
const ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;
const OPENCODE_ENV_REF_RE = /^\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}$/;
const BEARER_ENV_REF_RE = /^Bearer\s+(?:\$\{([A-Za-z_][A-Za-z0-9_]{0,127})\}|\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\})$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_ENV_VARS = 64;

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const plainWord = (value: unknown): value is string => typeof value === "string" && !UNSAFE_TEXT.test(value) && Buffer.from(value).toString() === value;
const safeName = (raw: string, fallback: string) => (SAFE_FIELD_NAME.test(raw) && !SECRET_KEY_LIKE.test(raw) ? raw : fallback);

export interface McpCopyOmission {
  field: string;
  kind: "secret" | "unsupported";
  reason: string;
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
    sourceFile: string;
    relativePath: string;
    transport: McpTransportKind;
  };
  canCopy: boolean;
  refusal: string | null;
  targetHarness: HarnessId | null;
  targets: McpCopyTargetSummary[];
  referencedEnvVars: string[];
  omittedSecrets: McpCopyOmission[];
  unsupportedFields: McpCopyOmission[];
  write: {
    harness: HarnessId;
    label: string;
    file: string;
    createsFile: boolean;
    container: "mcpServers" | "mcp" | null;
    added: string;
    afterSha256: string;
    reload: string | null;
  } | null;
  previewHash: string | null;
}

export interface McpCopyApplyResult {
  copied: true;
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
      return "Working directory is not carried over by the translator.";
    case "timeout":
    case "startup_timeout_sec":
    case "tool_timeout_sec":
      return "Timeout setting is not carried over by the translator.";
    case "disabled":
    case "enabled":
      return "On/off flag is not carried over; the copied server starts enabled.";
    case "enabled_tools":
    case "disabled_tools":
    case "autoApprove":
    case "alwaysAllow":
      return "Tool allow/deny list is not carried over by the translator.";
    case "oauth":
      return "OAuth settings are not carried over by the translator.";
    default:
      return "Not carried over by the translator (value never shown or copied).";
  }
}

function extractEnvRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const standard = ENV_REF_RE.exec(value);
  if (standard) return standard[1];
  const opencode = OPENCODE_ENV_REF_RE.exec(value);
  return opencode ? opencode[1] : null;
}

function extractBearerRef(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = BEARER_ENV_REF_RE.exec(value.trim());
  return match ? (match[1] ?? match[2] ?? null) : null;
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

function containerForHarness(harness: HarnessId): "mcpServers" | "mcp" | null {
  if (harness === "codex" || harness === "grok") return null;
  if (harness === "opencode") return "mcp";
  return "mcpServers";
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
  omittedSecrets: McpCopyOmission[];
  unsupportedFields: McpCopyOmission[];
}

function collectExtraFields(
  rawEntry: Record<string, unknown>,
  consumed: Set<string>,
  unsupportedFields: McpCopyOmission[],
  omittedSecrets: McpCopyOmission[],
): void {
  for (const key of Object.keys(rawEntry).sort()) {
    if (consumed.has(key)) continue;
    if (key === "env_http_headers") {
      const value = rawEntry[key];
      if (isRecord(value) && Object.keys(value).length > 0) {
        for (const hKey of Object.keys(value).sort()) {
          unsupportedFields.push({
            field: `env_http_headers.${safeName(hKey, "(header)")}`,
            kind: "unsupported",
            reason: "Environment-mapped custom headers are not supported by the translator (value never shown or copied).",
          });
        }
      } else {
        unsupportedFields.push({
          field: "env_http_headers",
          kind: "unsupported",
          reason: "Environment-mapped custom headers are not supported by the translator (value never shown or copied).",
        });
      }
      continue;
    }
    if (key === "env" || key === "environment") {
      const value = rawEntry[key];
      if (isRecord(value)) {
        for (const eKey of Object.keys(value).sort()) {
          omittedSecrets.push({
            field: `${key}.${safeName(eKey, "(env)")}`,
            kind: "secret",
            reason: "Environment entry cannot be carried on an HTTP server (value never shown or copied).",
          });
        }
      } else {
        omittedSecrets.push({ field: key, kind: "secret", reason: "Environment entry cannot be carried on an HTTP server (value never shown or copied)." });
      }
      continue;
    }
    if (key === "env_vars") {
      const value = rawEntry[key];
      if (Array.isArray(value) && value.length > 0) {
        for (const item of value) {
          const name = typeof item === "string" ? safeName(item, "(entry)") : "(entry)";
          unsupportedFields.push({
            field: `env_vars.${name}`,
            kind: "unsupported",
            reason: "Environment variable list cannot be carried on an HTTP server.",
          });
        }
      } else {
        unsupportedFields.push({ field: "env_vars", kind: "unsupported", reason: "Environment variable list cannot be carried on an HTTP server." });
      }
      continue;
    }
    if (key === "headers" || key === "http_headers") {
      const value = rawEntry[key];
      if (isRecord(value)) {
        for (const hKey of Object.keys(value).sort()) {
          omittedSecrets.push({
            field: `${key}.${safeName(hKey, "(header)")}`,
            kind: "secret",
            reason: "Headers are not carried on a stdio server (value never shown or copied).",
          });
        }
      } else {
        omittedSecrets.push({ field: key, kind: "secret", reason: "Headers are not carried on a stdio server (value never shown or copied)." });
      }
      continue;
    }
    if (key === "bearer_token_env_var") {
      unsupportedFields.push({
        field: "bearer_token_env_var",
        kind: "unsupported",
        reason: "Bearer token setting is not carried on a stdio server (value never shown or copied).",
      });
      continue;
    }
    unsupportedFields.push({
      field: safeName(key, "(field)"),
      kind: "unsupported",
      reason: unsupportedReason(key),
    });
  }
}

function extractSpec(source: RawInstalledMcpSource): ExtractedSpec {
  const { rawEntry, name, opencodeStyle } = source;
  const transport = detectSourceTransport(rawEntry, opencodeStyle);
  const referencedEnvVars: string[] = [];
  const omittedSecrets: McpCopyOmission[] = [];
  const unsupportedFields: McpCopyOmission[] = [];

  if (!SERVER_NAME.test(name) || Object.hasOwn(Object.prototype, name)) {
    return {
      transport,
      specBytes: null,
      refusal: "This server name cannot be translated: use a letter or underscore followed by up to 63 letters, digits, underscores or hyphens.",
      referencedEnvVars,
      omittedSecrets,
      unsupportedFields,
    };
  }

  const rawType = typeof rawEntry.type === "string" ? rawEntry.type.toLowerCase() : "";
  if (rawType === "sse" || transport === "sse") {
    collectExtraFields(rawEntry, new Set(["type", "url", "serverUrl", "httpUrl"]), unsupportedFields, omittedSecrets);
    return {
      transport: "sse",
      specBytes: null,
      refusal: "SSE servers are not supported by the translator. Configure a Streamable HTTP endpoint instead.",
      referencedEnvVars,
      omittedSecrets,
      unsupportedFields,
    };
  }

  const urlFields = (["url", "serverUrl", "httpUrl"] as const).filter((k) => rawEntry[k] !== undefined);
  const hasCommand = rawEntry.command !== undefined;
  if (urlFields.length > 0 && hasCommand) {
    return {
      transport,
      specBytes: null,
      refusal: "This server entry specifies both a command and a URL; cannot translate safely.",
      referencedEnvVars,
      omittedSecrets,
      unsupportedFields,
    };
  }

  if (urlFields.length > 0) {
    const consumed = new Set<string>(["type", ...urlFields, "headers", "http_headers", "bearer_token_env_var"]);
    const urlValues = urlFields.map((k) => rawEntry[k]);
    if (!urlValues.every((v): v is string => typeof v === "string") || new Set(urlValues).size > 1) {
      collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);
      return {
        transport: "http",
        specBytes: null,
        refusal: "This server entry has missing or conflicting URL fields; cannot translate safely.",
        referencedEnvVars,
        omittedSecrets,
        unsupportedFields,
      };
    }

    const rawUrl = urlValues[0];
    let urlRefusal: string | null = null;
    try {
      if (!plainWord(rawUrl) || rawUrl.includes("\\") || rawUrl !== rawUrl.trim() || /\s/.test(rawUrl)) throw new Error();
      const parsed = new URL(rawUrl);
      if (/\/sse(?:[/?#]|$)/i.test(parsed.pathname)) {
        urlRefusal = "SSE servers are not supported by the translator. Configure a Streamable HTTP endpoint instead.";
      } else {
        const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(parsed.hostname);
        const hasAuthHeader = rawEntry.bearer_token_env_var !== undefined || (["headers", "http_headers"] as const).some((h) => {
          const map = rawEntry[h];
          return isRecord(map) && Object.keys(map).some((k) => k.toLowerCase() === "authorization");
        });
        if (!(parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback && !hasAuthHeader)) ||
          parsed.username || parsed.password || parsed.hash || SECRET_ARG.test(parsed.pathname) ||
          redactMcpUrl(rawUrl).url !== parsed.toString()) {
          throw new Error();
        }
      }
    } catch {
      urlRefusal = "The server URL cannot be translated: use an HTTPS URL without embedded credentials, secret query parameters or fragments (HTTP is allowed only for unauthenticated loopback).";
    }

    let bearerTokenEnvVar: string | undefined;
    if (rawEntry.bearer_token_env_var !== undefined) {
      if (typeof rawEntry.bearer_token_env_var === "string" && ENV_NAME.test(rawEntry.bearer_token_env_var)) {
        bearerTokenEnvVar = rawEntry.bearer_token_env_var;
        referencedEnvVars.push(bearerTokenEnvVar);
      } else {
        omittedSecrets.push({
          field: "bearer_token_env_var",
          kind: "secret",
          reason: "Invalid bearer token variable name omitted (never shown or copied).",
        });
      }
    }

    for (const hField of ["headers", "http_headers"] as const) {
      const container = rawEntry[hField];
      if (container === undefined) continue;
      if (!isRecord(container)) {
        omittedSecrets.push({
          field: hField,
          kind: "secret",
          reason: "Unreadable header map omitted (value never shown or copied).",
        });
        continue;
      }
      for (const hKey of Object.keys(container).sort()) {
        const label = `${hField}.${safeName(hKey, "(header)")}`;
        const hVal = container[hKey];
        if (hKey.toLowerCase() === "authorization") {
          const ref = extractBearerRef(hVal);
          if (ref) {
            if (!bearerTokenEnvVar) {
              bearerTokenEnvVar = ref;
              referencedEnvVars.push(ref);
            } else if (bearerTokenEnvVar !== ref) {
              omittedSecrets.push({
                field: label,
                kind: "secret",
                reason: "Conflicting Authorization variable reference omitted; keeping bearer_token_env_var (value never shown or copied).",
              });
            }
          } else {
            omittedSecrets.push({
              field: label,
              kind: "secret",
              reason: "Literal or unsupported Authorization header omitted (never shown or copied).",
            });
          }
        } else {
          omittedSecrets.push({
            field: label,
            kind: "secret",
            reason: "Custom header omitted; the translator supports only a Bearer token env var reference (never shown or copied).",
          });
        }
      }
    }

    collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);
    if (urlRefusal) {
      return { transport: "http", specBytes: null, refusal: urlRefusal, referencedEnvVars, omittedSecrets, unsupportedFields };
    }
    if (rawUrl.startsWith("http://") && bearerTokenEnvVar) {
      return {
        transport: "http",
        specBytes: null,
        refusal: "Plain HTTP with a bearer token is refused; use HTTPS for authenticated endpoints.",
        referencedEnvVars,
        omittedSecrets,
        unsupportedFields,
      };
    }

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
      omittedSecrets,
      unsupportedFields,
    };
  }

  if (hasCommand) {
    const consumed = new Set<string>(["type", "command", "args", "env", "environment", "env_vars"]);
    let command: string;
    let args: string[];
    if (opencodeStyle && Array.isArray(rawEntry.command)) {
      if (rawEntry.command.length === 0 || !rawEntry.command.every((v): v is string => typeof v === "string")) {
        collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);
        return {
          transport: "stdio",
          specBytes: null,
          refusal: "This server entry has an invalid command list; cannot translate safely.",
          referencedEnvVars,
          omittedSecrets,
          unsupportedFields,
        };
      }
      command = rawEntry.command[0];
      args = rawEntry.command.slice(1);
      if (rawEntry.args !== undefined) {
        unsupportedFields.push({ field: "args", kind: "unsupported", reason: "Separate args ignored because command is already a list." });
      }
    } else if (typeof rawEntry.command === "string") {
      command = rawEntry.command;
      if (rawEntry.args === undefined) args = [];
      else if (Array.isArray(rawEntry.args) && rawEntry.args.every((v): v is string => typeof v === "string")) args = rawEntry.args;
      else {
        collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);
        return {
          transport: "stdio",
          specBytes: null,
          refusal: "This server entry has invalid stdio arguments; cannot translate safely.",
          referencedEnvVars,
          omittedSecrets,
          unsupportedFields,
        };
      }
    } else {
      collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);
      return {
        transport: "stdio",
        specBytes: null,
        refusal: "This server entry has an invalid command; cannot translate safely.",
        referencedEnvVars,
        omittedSecrets,
        unsupportedFields,
      };
    }

    const envVars: string[] = [];
    const seenUpper = new Set<string>();
    const addEnvRef = (key: string, fieldPrefix: string) => {
      if (setsStartupEnv({ [key]: "" })) {
        unsupportedFields.push({
          field: `${fieldPrefix}.${safeName(key, "(env)")}`,
          kind: "unsupported",
          reason: "Startup environment variable refused by translator (never copied).",
        });
        return;
      }
      if (seenUpper.has(key.toUpperCase())) {
        unsupportedFields.push({
          field: `${fieldPrefix}.${safeName(key, "(env)")}`,
          kind: "unsupported",
          reason: "Duplicate environment variable name (case-insensitive) omitted.",
        });
        return;
      }
      if (envVars.length >= MAX_ENV_VARS) {
        unsupportedFields.push({
          field: `${fieldPrefix}.${safeName(key, "(env)")}`,
          kind: "unsupported",
          reason: `Exceeds the ${MAX_ENV_VARS}-variable translator limit; omitted.`,
        });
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
        omittedSecrets.push({
          field: envField,
          kind: "secret",
          reason: "Unreadable environment map omitted (value never shown or copied).",
        });
        continue;
      }
      for (const eKey of Object.keys(container).sort()) {
        const field = `${envField}.${safeName(eKey, "(env)")}`;
        if (!ENV_NAME.test(eKey)) {
          omittedSecrets.push({
            field,
            kind: "secret",
            reason: "Invalid environment variable name omitted (value never shown or copied).",
          });
          continue;
        }
        const ref = extractEnvRef(container[eKey]);
        if (ref === eKey) {
          addEnvRef(eKey, envField);
        } else if (ref !== null) {
          omittedSecrets.push({
            field,
            kind: "secret",
            reason: "References another variable name; the translator carries only same-name references (never shown or copied).",
          });
        } else {
          omittedSecrets.push({
            field,
            kind: "secret",
            reason: "Literal value omitted (never shown or copied).",
          });
        }
      }
    }

    if (rawEntry.env_vars !== undefined) {
      if (!Array.isArray(rawEntry.env_vars)) {
        unsupportedFields.push({ field: "env_vars", kind: "unsupported", reason: "Unreadable env_vars list omitted." });
      } else {
        for (const item of rawEntry.env_vars) {
          if (typeof item !== "string" || !ENV_NAME.test(item)) {
            const label = typeof item === "string" ? `env_vars.${safeName(item, "(entry)")}` : "env_vars.(entry)";
            omittedSecrets.push({
              field: label,
              kind: "secret",
              reason: "Invalid environment variable name omitted (never shown or copied).",
            });
            continue;
          }
          addEnvRef(item, "env_vars");
        }
      }
    }

    collectExtraFields(rawEntry, consumed, unsupportedFields, omittedSecrets);

    if (!plainWord(command) || !command.trim() || /^[~-]/.test(command)) {
      return {
        transport: "stdio",
        specBytes: null,
        refusal: "The server command cannot be translated: it must name one installed program without interpolation.",
        referencedEnvVars,
        omittedSecrets,
        unsupportedFields,
      };
    }
    if (args.length > 96 || !args.every(plainWord) || args.some((arg) => SECRET_ARG.test(arg)) || mcpArgsHideValues(args)) {
      return {
        transport: "stdio",
        specBytes: null,
        refusal: "The server arguments contain substitutions or credential values and cannot be copied (values never shown).",
        referencedEnvVars,
        omittedSecrets,
        unsupportedFields,
      };
    }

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
      omittedSecrets,
      unsupportedFields,
    };
  }

  collectExtraFields(rawEntry, new Set(["type"]), unsupportedFields, omittedSecrets);
  return {
    transport: "unknown",
    specBytes: null,
    refusal: "This server entry has neither a command nor a URL; cannot translate.",
    referencedEnvVars,
    omittedSecrets,
    unsupportedFields,
  };
}

function loadSourceOrThrow(id: string, options: Options): RawInstalledMcpSource {
  if (typeof id !== "string" || !id) throw new PackdeckError("Choose an installed tool server to copy.");
  const stashed = loadStashedMcp(options.home).find((item) => item.id === id && item.action === "stash");
  if (stashed) throw new PackdeckError("Switch this tool server on before copying it to another agent.");
  const source = readRawInstalledMcpSource(options.homes, id);
  if (!source) throw new PackdeckError("Only installed tool servers can be copied to another agent.");
  return source;
}

function computePreview(source: RawInstalledMcpSource, targetHarness: HarnessId | undefined, options: Options): {
  preview: McpCopyPreview;
  specBytes: Buffer | null;
  translationSha256: string | null;
} {
  const extracted = extractSpec(source);
  const candidates = candidateHarnesses(source);
  const baseSource = {
    id: source.id,
    name: source.name,
    harnesses: source.harnesses,
    sourceFile: source.file,
    relativePath: source.relativePath,
    transport: extracted.transport,
  };

  if (extracted.refusal || !extracted.specBytes) {
    const targets: McpCopyTargetSummary[] = candidates.map((h) => ({
      harness: h,
      label: agentName(h),
      file: null,
      detected: false,
      writable: false,
      createsFile: false,
      reason: extracted.refusal,
    }));
    const picked = targetHarness && candidates.includes(targetHarness) ? targetHarness : candidates[0] ?? null;
    return {
      preview: {
        source: baseSource,
        canCopy: false,
        refusal: extracted.refusal,
        targetHarness: picked,
        targets,
        referencedEnvVars: extracted.referencedEnvVars,
        omittedSecrets: extracted.omittedSecrets,
        unsupportedFields: extracted.unsupportedFields,
        write: null,
        previewHash: null,
      },
      specBytes: null,
      translationSha256: null,
    };
  }

  const targetSummaries: McpCopyTargetSummary[] = [];
  const translations = new Map<HarnessId, ReturnType<typeof previewMcpTranslation>>();
  let globalRefusal: string | null = null;

  for (const h of candidates) {
    try {
      const translated = previewMcpTranslation(extracted.specBytes, options, [h]);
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
        reason: write ? null : skip?.reason ?? "cannot copy to this agent",
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.startsWith(`${h}: `)) {
        globalRefusal = message;
        break;
      }
      targetSummaries.push({
        harness: h,
        label: agentName(h),
        file: null,
        detected: true,
        writable: false,
        createsFile: false,
        reason: message.slice(`${h}: `.length),
      });
    }
  }

  if (globalRefusal) {
    const picked = targetHarness && candidates.includes(targetHarness) ? targetHarness : candidates[0] ?? null;
    return {
      preview: {
        source: baseSource,
        canCopy: false,
        refusal: globalRefusal,
        targetHarness: picked,
        targets: candidates.map((h) => ({
          harness: h,
          label: agentName(h),
          file: null,
          detected: false,
          writable: false,
          createsFile: false,
          reason: globalRefusal,
        })),
        referencedEnvVars: extracted.referencedEnvVars,
        omittedSecrets: extracted.omittedSecrets,
        unsupportedFields: extracted.unsupportedFields,
        write: null,
        previewHash: null,
      },
      specBytes: null,
      translationSha256: null,
    };
  }

  if (targetHarness !== undefined && !candidates.includes(targetHarness)) {
    throw new PackdeckError(`"${targetHarness}" is not a valid copy destination for this tool server.`);
  }

  const picked = targetHarness
    ?? targetSummaries.find((t) => t.writable)?.harness
    ?? targetSummaries.find((t) => t.detected)?.harness
    ?? candidates[0]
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
        omittedSecrets: extracted.omittedSecrets,
        unsupportedFields: extracted.unsupportedFields,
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
      omittedSecrets: extracted.omittedSecrets,
      unsupportedFields: extracted.unsupportedFields,
      write: chosenWrite && picked ? {
        harness: picked,
        label: agentName(picked),
        file: chosenWrite.file,
        createsFile: chosenWrite.createsFile,
        container: containerForHarness(picked),
        added: chosenWrite.added,
        afterSha256: chosenWrite.afterSha256,
        reload: reloadForHarness(picked),
      } : null,
      previewHash,
    },
    specBytes: extracted.specBytes,
    translationSha256: chosen?.sha256 ?? null,
  };
}

export function previewMcpCopy(id: string, targetHarness: HarnessId | undefined, options: Options): McpCopyPreview {
  const source = loadSourceOrThrow(id, options);
  return computePreview(source, targetHarness, options).preview;
}

export function applyMcpCopy(id: string, targetHarness: HarnessId, previewHash: string, options: Options): McpCopyApplyResult {
  if (!SHA256_RE.test(previewHash)) {
    throw new PackdeckError("Confirming a tool server copy requires the exact 64-character preview hash.");
  }
  const source = loadSourceOrThrow(id, options);
  const { preview, specBytes, translationSha256 } = computePreview(source, targetHarness, options);
  if (preview.refusal) throw new PackdeckError(preview.refusal);
  if (!preview.canCopy || !preview.write || !specBytes || !translationSha256) {
    const why = preview.targets.find((t) => t.harness === targetHarness)?.reason ?? "this destination is not writable";
    throw new PackdeckError(`Cannot copy ${source.name} to ${agentName(targetHarness)}: ${why}`);
  }
  if (preview.previewHash !== previewHash) {
    throw new PackdeckError("The source server or destination settings changed since you previewed this copy. Review the updated preview and confirm again.");
  }
  applyMcpTranslation(specBytes, translationSha256, options, [targetHarness]);
  return {
    copied: true,
    name: source.name,
    targetHarness,
    label: preview.write.label,
    file: preview.write.file,
    createsFile: preview.write.createsFile,
    reload: preview.write.reload,
  };
}
