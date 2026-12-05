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
];

export function credentialIn(text: string): boolean {
  return CREDENTIAL_TEXT.some((pattern) => pattern.test(text));
}

export function credentialName(relative: string): boolean {
  const name = relative.split("/").pop() ?? relative;
  return CREDENTIAL_NAMES.some((pattern) => pattern.test(name));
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
    const leave = (reason: string) => omitted.push({ path: relative, reason });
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
// Given what a review shares, a finding about a file or skill that is not shared stays out too, since its message
// can quote the file or name the skill; a name clash goes out only when every skill in it is shared.
export function findingsText(checks: CheckReport | null, scope?: { files: string[]; skills: string[] }): string {
  if (!checks) return "[]";
  const inScope = (finding: CheckReport["findings"][number]) => {
    if (!scope) return true;
    if (finding.file !== null) return scope.files.includes(finding.file);
    if (finding.clash) return finding.clash.every((code) => scope.skills.includes(code));
    return finding.skill === null || scope.skills.includes(finding.skill);
  };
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

// The folders a request must never name: this computer's home folder and the Packdeck library. A file's own text
// can mention them, so they are replaced in the finished text, which is then exactly what the person sees and copies.
export function withoutLocalPaths(text: string, home: string): string {
  const folders = [path.resolve(home), os.homedir()]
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
  return result;
}

// Characters a reader cannot see are written as escapes, so the text shown is every character that is copied.
const INVISIBLE = /[­؜᠎​-‏‪-‮⁠-⁤⁦-⁩﻿]|\uDB40[\uDC00-\uDC7F]/g;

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
): DraftRequest {
  const rendered = renderPrompt(promptId, values);
  const text = visible(withoutLocalPaths(rendered.text, home));
  // The parts are screened one by one; this holds the whole finished text to the same rule, so a credential that
  // reached it some other way, such as in a skill name, stops the request instead of going out.
  assertNoCredential(text, "the request");
  return {
    id,
    kind,
    prompt: { ...rendered, text },
    shared: shared.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.text, "utf8") })),
    omitted,
    reply,
  };
}
