import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckReport } from "./checks.ts";
import { AGENTS } from "./compatibility.ts";
import { renderPrompt, type PromptId } from "./prompts.ts";
import { FILES_REPLY_LIMITS } from "./replies.ts";
import { PackdeckError } from "./store.ts";
import type { AgentId } from "./types.ts";

// What a request may share. The caps match a files reply, so a fix request can always carry back every file a
// build reply could hold.
export const SHARE_LIMITS = { files: 200, fileBytes: FILES_REPLY_LIMITS.fileBytes, totalBytes: FILES_REPLY_LIMITS.totalBytes };

export interface SharedFile {
  path: string;
  text: string;
}

export interface Omitted {
  path: string;
  reason: string;
}

// File names that hold credentials by convention. A request leaves them out whatever they contain.
const CREDENTIAL_NAMES = [
  /^\.env(?:\..*)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^\.(?:npmrc|pypirc|netrc|git-credentials|pgpass)$/i,
  /^_netrc$/i,
  /^credentials(?:\.json)?$/i,
  /^\.(?:dockercfg|htpasswd|vault-token|boto|s3cfg|terraformrc)$/i,
  /^(?:auth|secrets?)\.(?:json|ya?ml|toml)$/i,
  /\.tfvars(?:\.json)?$/i,
  /^service[-_]?account.*\.json$/i,
];

// Credential stores known by their folder as well as their name, such as a Docker or kubectl login.
const CREDENTIAL_PATHS = [
  /(?:^|\/)\.docker\/config\.json$/i,
  /(?:^|\/)\.aws\/(?:credentials|config)$/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.config\/gh\/hosts\.ya?ml$/i,
  /(?:^|\/)\.gnupg\//i,
  /(?:^|\/)\.ssh\//i,
];

// Token shapes issued by common services, private key blocks and passwords written into links. Matching any one
// keeps the text out of a request.
const CREDENTIAL_TEXT = [
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}/,
  /\bnpm_[A-Za-z0-9]{36}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  // A Docker login keeps base64 of user:password under "auth".
  /"auth"\s*:\s*"[A-Za-z0-9+/]{12,}={0,2}"/,
  /\bAuthorization\s*:\s*(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/i,
];

// A credential field written with its value, such as password = "s3cretValue9". The value must look like a real
// one: eight or more characters holding both a letter and a digit, and not a placeholder like <token> or ${TOKEN}.
const CREDENTIAL_FIELD = /["']?\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key)["']?\s*[:=]\s*["']?([^\s"'<>${},;]{8,})/gi;

function credentialField(text: string): boolean {
  for (const match of text.matchAll(CREDENTIAL_FIELD)) {
    if (/[A-Za-z]/.test(match[1]) && /[0-9]/.test(match[1])) return true;
  }
  return false;
}

export function credentialIn(text: string): boolean {
  return CREDENTIAL_TEXT.some((pattern) => pattern.test(text)) || credentialField(text);
}

export function credentialName(relative: string): boolean {
  const name = relative.split("/").pop() ?? relative;
  return CREDENTIAL_NAMES.some((pattern) => pattern.test(name)) || CREDENTIAL_PATHS.some((pattern) => pattern.test(relative));
}

// A left-out path is still listed for the person, so a credential written into the path itself is masked there.
export function maskedPath(relative: string): string {
  if (!credentialIn(relative)) return relative;
  const masked = relative.split("/").map((part) => (credentialIn(part) ? "[hidden]" : part)).join("/");
  // A credential can span parts, such as a link with a password; then the whole path is hidden.
  return credentialIn(masked) ? "[hidden]" : masked;
}

export function assertNoCredential(text: string, what: string): void {
  if (credentialIn(text)) throw new PackdeckError(`${what} looks like it holds a credential, such as a token or private key; remove it first`);
}

// Reads the chosen files under root for sharing. Only regular UTF-8 text files within the caps are shared, never
// through a link; everything else is listed as left out with the reason.
export function shareFiles(root: string, relatives: string[]): { shared: SharedFile[]; omitted: Omitted[] } {
  const shared: SharedFile[] = [];
  const omitted: Omitted[] = [];
  let total = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const relative of [...relatives].sort()) {
    const leave = (reason: string) => omitted.push({ path: maskedPath(relative), reason });
    if (credentialName(relative)) { leave("a file that holds credentials by name"); continue; }
    if (credentialIn(relative)) { leave("its path looks like it holds a credential"); continue; }
    const file = path.join(root, ...relative.split("/"));
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch { leave("missing"); continue; }
    if (!stat.isFile()) { leave("not a regular file"); continue; }
    if (stat.size > SHARE_LIMITS.fileBytes) { leave(`over ${SHARE_LIMITS.fileBytes} bytes`); continue; }
    let text: string;
    try { text = decoder.decode(fs.readFileSync(file)); } catch { leave("not UTF-8 text"); continue; }
    if (text.includes("\0")) { leave("not text"); continue; }
    if (credentialIn(text)) { leave("looks like it holds a credential"); continue; }
    if (shared.length >= SHARE_LIMITS.files) { leave(`more than ${SHARE_LIMITS.files} files`); continue; }
    const size = Buffer.byteLength(text, "utf8");
    if (total + size > SHARE_LIMITS.totalBytes) { leave(`over ${SHARE_LIMITS.totalBytes} bytes in total`); continue; }
    total += size;
    shared.push({ path: relative, text });
  }
  return { shared, omitted };
}

export function agentLabels(agents: AgentId[]): string {
  return AGENTS.filter((agent) => agents.includes(agent.id)).map((agent) => agent.label).join(", ");
}

// Only Packdeck's own findings go out, as the current scan reports them: never earlier AI findings or replies.
// Given the files a request shares, only findings about one of those files go out: a finding about another file,
// or about no single file such as a name clash with the library, can quote or name what is not shared.
export function findingsText(checks: CheckReport | null, sharedFiles?: string[]): string {
  if (!checks) return "[]";
  const inScope = (finding: CheckReport["findings"][number]) => !sharedFiles || (finding.file !== null && sharedFiles.includes(finding.file));
  const findings = checks.findings.filter((finding) => inScope(finding) && !credentialIn(finding.message));
  return JSON.stringify(findings.map((finding) => ({
    rule: finding.rule,
    severity: finding.severity,
    blocking: Boolean(finding.blocking),
    file: finding.file,
    line: finding.line,
    message: finding.message,
  })), null, 2);
}

export function filesText(files: SharedFile[]): string {
  return JSON.stringify(files, null, 2);
}

export interface DraftRequest {
  id: string;
  kind: "build" | "fix" | "security" | "compatibility";
  prompt: { id: PromptId; version: number; text: string };
  shared: { path: string; bytes: number }[];
  omitted: Omitted[];
  reply: string;
}

// Paths that name a place on some computer rather than in the draft: any Windows drive or network path, and a
// Unix path into a person's home or a mounted volume. Common system paths such as /usr/bin/env name no one's files
// and stay. A path ends at a space, quote or bracket, and a sentence's closing dot stays.
const SEGMENT = String.raw`[^\s"'<>|*?\\/:]*[^\s"'<>|*?\\/:.,;]`;
const LOCAL_PATHS = [
  new RegExp(String.raw`(?<![\w~])[A-Za-z]:(?:(?:\\+|/)${SEGMENT})+`, "g"),
  new RegExp(String.raw`(?<![\w~])[A-Za-z]:(?:\\+|/)`, "g"),
  new RegExp(String.raw`(?<![\w:/\\])(?:\\{2,}|//)${SEGMENT}(?:(?:\\+|/)${SEGMENT})+`, "g"),
  new RegExp(String.raw`(?<![\w.~$/-])/(?:Users|home|Volumes|mnt|media)/${SEGMENT}(?:/${SEGMENT})*`, "g"),
  new RegExp(String.raw`(?<![\w.~$/-])/root(?:/${SEGMENT})*(?![\w-])`, "g"),
];

// The folders a request must never name: this computer's home folder, the Packdeck library, the temporary folder
// and any other folder the caller names, such as an imported folder, then any other local path. A file's own text
// can mention them, so they are replaced in the finished text, which is then exactly what the person sees and copies.
export function withoutLocalPaths(text: string, home: string, others: string[] = []): string {
  const real = (folder: string) => { try { return fs.realpathSync.native(folder); } catch { return folder; } };
  const folders = [...new Set([path.resolve(home), os.homedir(), os.tmpdir(), ...others.map((folder) => path.resolve(folder))].flatMap((folder) => [folder, real(folder)]))]
    .filter((folder) => folder.length > 3)
    .sort((left, right) => right.length - left.length);
  let result = text;
  for (const folder of folders) {
    const parts = folder.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    // Any run of backslashes or one slash between the folder's parts: a file may already escape a Windows path,
    // and writing it as JSON doubles every backslash again. Only the whole folder name is replaced, so
    // C:\Users\Ann leaves C:\Users\Anna and C:\Users\Ann.old alone, while a sentence may end after it.
    const pattern = `${parts.join("(?:\\\\+|/)")}(?![\\w-]|\\.[\\w-])`;
    result = result.replace(new RegExp(pattern, process.platform === "win32" ? "gi" : "g"), "~");
  }
  for (const pattern of LOCAL_PATHS) result = result.replace(pattern, "<local path>");
  return result;
}

// Characters a reader cannot see are written as escapes, so the text shown is every character that is copied.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\uDB40[\uDC00-\uDC7F]/g;

export function visible(text: string): string {
  return text.replace(INVISIBLE, (match) => Array.from({ length: match.length }, (_, index) => `\\u${match.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""));
}

export function finishRequest(
  home: string,
  id: string,
  kind: DraftRequest["kind"],
  promptId: PromptId,
  values: Record<string, string>,
  shared: SharedFile[],
  omitted: Omitted[],
  reply: string,
  folders: string[] = [],
): DraftRequest {
  const rendered = renderPrompt(promptId, values);
  const clean = (value: string) => visible(withoutLocalPaths(value, home, folders));
  const text = clean(rendered.text);
  // The parts are screened one by one; this holds the whole finished text to the same rule, so a credential that
  // reached it some other way, such as in a skill name, stops the request instead of going out.
  assertNoCredential(text, "the request");
  return {
    id,
    kind,
    prompt: { ...rendered, text },
    shared: shared.map((file) => ({ path: clean(file.path), bytes: Buffer.byteLength(file.text, "utf8") })),
    omitted: omitted.map((item) => ({ path: clean(maskedPath(item.path)), reason: item.reason })),
    reply,
  };
}
