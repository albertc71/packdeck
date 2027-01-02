// A value that only points at another place: ${VAR}, $VAR, {env:VAR}, %VAR%, or a COPILOT_MCP_ secret name as
// GitHub Copilot's settings name their secrets, with an optional scheme word before it.
const REFERENCE_PART = /\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\{env:[^}]*\}|\{\{[^}]*\}\}|%[A-Za-z_][A-Za-z0-9_]*%|\bCOPILOT_MCP_[A-Za-z0-9_]+/g;
const SCHEME_WORDS = /^(?:bearer|basic|token)\s+/i;
const SENSITIVE_NAME = /(?:api[-_]?key|access[-_]?key|token|secret|passw(?:or)?d|passphrase|credential|private[-_]?key|session[-_]?key|cookie|authorization|(?:^|[-_])(?:auth|key|pat|pwd)(?:[-_]|$))/i;
const SENSITIVE_CAMEL = /[a-z](?:Key|Auth|Pat)$/;
// Names that hold where or how much, not the credential itself: TOKEN_URL, AUTH_TYPE, MAX_OUTPUT_TOKENS, keyFile.
const NOT_A_SECRET_NAME = /[-_](?:file|path|dir|url|uri|host|port|name|id|region|endpoint|var|env|type|header|count|limit|tokens|ttl|timeout|mode|method|scheme|provider|scopes?|strategy|enabled|required|version)$/i;
const NOT_A_SECRET_CAMEL = /[a-z](?:File|Path|Dir|Url|Uri|Host|Port|Name|Id|Region|Endpoint|EnvVar|Var|Type|Header|Count|Limit|Tokens|Timeout|Mode|Method|Scheme|Provider|Scopes?|Strategy|Enabled|Required|Version)$/;
// Containers whose values name environment variables rather than hold credentials (Codex env_http_headers, env_vars).
const REFERENCE_CONTAINERS = /^(?:env_http_headers|env_vars)$/i;
// Shapes that are credentials wherever they appear.
const TOKEN_SHAPES: RegExp[] = [
  /\bsk-(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Z])[A-Za-z0-9_-]{20,}/,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bhf_[A-Za-z0-9]{30,}/,
  /\bnpm_[A-Za-z0-9]{30,}/,
  /\bxai-[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
// Words that name a setting's state rather than hold a credential.
const PLAIN_WORDS = /^(?:true|false|null|none|undefined|default|on|off|yes|no|[0-9]{1,8})$/i;
const MAX_DEPTH = 6;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isReference(value: string): boolean {
  const rest = value.trim().replace(SCHEME_WORDS, "").replace(REFERENCE_PART, "");
  return !/[A-Za-z0-9]/.test(rest);
}

function isLiteralSecretValue(value: string): boolean {
  const text = value.trim();
  return text !== "" && !isReference(text) && !PLAIN_WORDS.test(text) && !looksLikePath(text);
}

function looksLikePath(value: string): boolean {
  return /^(?:[~.]?[\\/]|[A-Za-z]:[\\/])/.test(value.trim());
}

function hasTokenShape(value: string): boolean {
  return TOKEN_SHAPES.some((shape) => shape.test(value));
}

export function sensitiveName(name: string): boolean {
  if (NOT_A_SECRET_NAME.test(name) || NOT_A_SECRET_CAMEL.test(name)) return false;
  return SENSITIVE_NAME.test(name) || SENSITIVE_CAMEL.test(name);
}

// A name as it may be shown: a name that is itself shaped like a credential, or is not a plain name, is withheld,
// so a key written where its name belongs is not printed either.
export function shownName(name: string): string {
  return /^[\p{L}\p{N} _.@/:+-]{1,80}$/u.test(name) && !hasTokenShape(name) ? name : "(name withheld)";
}

// The name a command-line word gives before its value (--token=…, Authorization: …), when that part is a plain name.
function argumentName(arg: string, separator: string): string | null {
  const at = arg.indexOf(separator);
  if (at <= 0) return null;
  const name = arg.slice(0, at).trim();
  return /^-{0,2}[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) && !hasTokenShape(name) ? name : null;
}

// Credentials inside an address: a password, or a query value named like a credential or shaped like one. Each is
// returned as words for a label, never with the value.
function addressCredentials(value: string): string[] {
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value.trim())) return [];
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return [];
  }
  const found: string[] = [];
  let password = url.password;
  try {
    password = decodeURIComponent(password);
  } catch {
    // Kept as written; it is judged, never shown.
  }
  if (password && !isReference(password)) found.push("password in address");
  for (const [name, query] of url.searchParams) {
    if ((sensitiveName(name) && isLiteralSecretValue(query)) || hasTokenShape(query)) found.push(`query ${shownName(name)}`);
  }
  return found;
}

// What makes one command-line word a credential, as words for its label ("" for a bare token): a credential-named flag
// before it, NAME=value, Name: value, an address, or a token shape. The part after a flag such as --env= or --header=
// is read the same way once.
function argumentCredentials(arg: string, flagBefore: string | null, nested = false): string[] {
  const address = addressCredentials(arg);
  if (address.length) return address;
  if (flagBefore && sensitiveName(flagBefore.replace(/^--?/, "")) && !arg.startsWith("-") && isLiteralSecretValue(arg)) return [`value of ${flagBefore}`];
  const assigned = argumentName(arg, "=");
  if (assigned) {
    const rest = arg.slice(arg.indexOf("=") + 1);
    if (sensitiveName(assigned.replace(/^--?/, ""))) return isLiteralSecretValue(rest) ? [assigned] : [];
    const inner = nested ? [] : argumentCredentials(rest, null, true);
    if (inner.length) return inner.map((words) => (words ? `${words} in ${assigned}` : assigned));
  }
  const header = argumentName(arg, ":");
  if (header && sensitiveName(header) && isLiteralSecretValue(arg.slice(arg.indexOf(":") + 1))) return [`${header} header`];
  return hasTokenShape(arg) ? [""] : [];
}

function argvFields(argv: string[], label: string): string[] {
  return argv.flatMap((arg, index) => {
    const previous = index > 0 ? argv[index - 1] : "";
    const flagBefore = /^--?[A-Za-z][\w-]{0,63}$/.test(previous) ? previous : null;
    return argumentCredentials(arg, flagBefore).map((words) => (words ? `${label}[${index}] (${words})` : `${label}[${index}]`));
  });
}

// Names of the fields holding a literal credential, anywhere in one server's settings. A field is named, its value
// never leaves this function.
export function plaintextSecretFields(entry: Record<string, unknown>): string[] {
  const fields: string[] = [];
  const visit = (value: unknown, key: string, label: string, depth: number): void => {
    if (depth > MAX_DEPTH) return;
    if (typeof value === "string") {
      const address = addressCredentials(value);
      if (address.length) fields.push(...address.map((words) => `${label} (${words})`));
      else if (hasTokenShape(value) || (sensitiveName(key) && isLiteralSecretValue(value))) fields.push(label);
      return;
    }
    if (Array.isArray(value)) {
      // A list named like a credential (api_keys, tokens) holds credentials; any other list of words is read as a
      // command line.
      const strings = value.filter((item): item is string => typeof item === "string");
      if (strings.length === value.length && !sensitiveName(key)) fields.push(...argvFields(strings, label));
      else value.forEach((item, index) => visit(item, key, `${label}[${index}]`, depth + 1));
      return;
    }
    if (!isRecord(value)) return;
    for (const [name, inner] of Object.entries(value)) {
      if (REFERENCE_CONTAINERS.test(name)) continue;
      const at = label ? `${label}.${shownName(name)}` : shownName(name);
      if (hasTokenShape(name)) fields.push(at);
      visit(inner, name, at, depth + 1);
    }
  };
  visit(entry, "", "", 0);
  return [...new Set(fields)];
}
