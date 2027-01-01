import fs from "node:fs";
import { fileStep, PackdeckError } from "./store.ts";
import type { AgentId } from "./types.ts";

export const FILES_REPLY_LIMITS = { files: 40, fileBytes: 128 * 1024, totalBytes: 512 * 1024, replyBytes: 1024 * 1024 };
// A reply pasted to validate a draft, or the reply a Send hands to that same step.
export const PASTED_DRAFT_BYTES = 65536;
export const REVIEW_REPLY_LIMITS = { findings: 200, messageChars: 1000, replyBytes: 256 * 1024 };

export interface FilesReply {
  name: string;
  description: string;
  files: { path: string; text: string }[];
  // A fix reply answers a fix request: it holds skill files only, and the build's other parts stay as checked.
  fix?: true;
}

export interface AiFinding {
  source: "ai";
  review: "security" | "compatibility";
  prompt: string;
  promptVersion: number;
  file: string | null;
  line: number | null;
  severity: "blocker" | "warning";
  rule: string;
  message: string;
}

export interface CompatibilityNote {
  agent: AgentId;
  works: "yes" | "partial" | "no";
  notes: string;
}

function fail(message: string): never {
  throw new PackdeckError(`invalid reply: ${message}`, "INVALID_USAGE");
}

function object(value: unknown, where: string, keys: string[], required: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !keys.includes(key));
  // The key itself is not named: it is the reply's own text, which a refusal never repeats.
  if (unknown.length > 0) fail(`${where} has a key other than ${keys.join(", ")}`);
  for (const key of required) if (!(key in record)) fail(`${where} needs ${key}`);
  return record;
}

function text(value: unknown, where: string, min: number, max: number): string {
  if (typeof value !== "string") fail(`${where} must be text`);
  const length = [...value].length;
  if (length < min || length > max) fail(`${where} must be ${min} to ${max} characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) fail(`${where} has control characters`);
  return value;
}

// Strict means the whole reply is one JSON object: no fences, prose or trailing text, within a byte cap.
export function parseReplyText(raw: string | Buffer, maxBytes: number): unknown {
  const bytes = typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw.length;
  if (bytes > maxBytes) fail(`over ${maxBytes} bytes`);
  let source: string;
  try {
    source = typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    fail("not UTF-8 text");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ""));
  } catch {
    fail("not a single JSON object");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("not a single JSON object");
  return parsed;
}

// One intake for review replies from every caller. Text and bytes are parsed strictly; an object a caller already
// parsed is measured as JSON, so the same byte cap holds for the CLI, the app and the engine.
export function reviewReply(raw: unknown): unknown {
  if (typeof raw === "string" || Buffer.isBuffer(raw)) return parseReplyText(raw, REVIEW_REPLY_LIMITS.replyBytes);
  let text: string | undefined;
  try {
    text = JSON.stringify(raw);
  } catch {
    text = undefined;
  }
  if (text === undefined) fail("not a single JSON object");
  return parseReplyText(text, REVIEW_REPLY_LIMITS.replyBytes);
}

// Reads at most one byte past the cap, so a file that grows or is huge is refused without reading all of it.
export function readReplyFile(file: string, maxBytes: number): Buffer {
  let handle: number;
  try {
    handle = fs.openSync(file, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (error instanceof PackdeckError || typeof code !== "string") throw error;
    throw new PackdeckError(
      `this computer cannot open the reply file${/^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}`,
      { cause: error, code: code === "ENOENT" ? "NOT_FOUND" : "RUNTIME_ERROR" },
    );
  }
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    fileStep("read the reply file", () => {
      for (let read = -1; read !== 0 && length < buffer.length; length += read) read = fs.readSync(handle, buffer, length, buffer.length - length, null);
    });
    if (length > maxBytes) fail(`over ${maxBytes} bytes`);
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(handle);
  }
}

// Windows refuses these names with any extension, and drops a trailing dot or space, which would make two paths one file.
const RESERVED = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9])(?:\..*)?$/i;
const SUPERSCRIPT_DIGITS = String.fromCharCode(0xb9, 0xb2, 0xb3);

function reserved(part: string): boolean {
  return RESERVED.test(part) || (/^(?:com|lpt)/i.test(part) && SUPERSCRIPT_DIGITS.includes(part[3]) && (part.length === 4 || part[4] === "."));
}

export function safeRelativePath(value: string): boolean {
  if (!value || value.length > 300 || value.includes("\\") || value.includes("\0") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) return false;
  return value.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !reserved(part) && !/[. ]$/.test(part) && !/[\u0000-\u001f\u007f<>:"|?*]/.test(part));
}

export function parseFilesReply(value: unknown): FilesReply {
  const record = object(value, "reply", ["fix", "name", "description", "files"], ["name", "description", "files"]);
  if ("fix" in record && record.fix !== true) fail("fix must be true when given");
  const name = text(record.name, "name", 1, 64);
  const description = text(record.description, "description", 1, 1024);
  if (!Array.isArray(record.files) || record.files.length === 0) fail("files must be a non-empty list");
  if (record.files.length > FILES_REPLY_LIMITS.files) fail(`more than ${FILES_REPLY_LIMITS.files} files`);
  let total = 0;
  const seen = new Set<string>();
  const files = record.files.map((item, index) => {
    const file = object(item, `files[${index}]`, ["path", "text"], ["path", "text"]);
    if (typeof file.path !== "string" || !safeRelativePath(file.path)) fail(`files[${index}] has an unsafe path`);
    if (typeof file.text !== "string") fail(`files[${index}] text must be text`);
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) fail(`files[${index}] repeats a path`);
    seen.add(folded);
    const size = Buffer.byteLength(file.text, "utf8");
    if (size > FILES_REPLY_LIMITS.fileBytes) fail(`files[${index}] is over ${FILES_REPLY_LIMITS.fileBytes} bytes`);
    total += size;
    if (total > FILES_REPLY_LIMITS.totalBytes) fail(`files are over ${FILES_REPLY_LIMITS.totalBytes} bytes in total`);
    return { path: file.path, text: file.text };
  });
  checkReplyPaths(files);
  return { name, description, files, ...(record.fix === true ? { fix: true as const } : {}) };
}

// The rules a set of paths must keep together, for a reply alone and for a fix reply with the parts it keeps. A
// refusal names a file by label, its place in the reply by default, never by its path.
export function checkReplyPaths(files: { path: string }[], label: (index: number) => string = (index) => `files[${index}]`): void {
  const seen = new Set<string>();
  files.forEach((file, index) => {
    const folded = file.path.toLowerCase();
    if (seen.has(folded)) fail(`${label(index)} repeats a path`);
    seen.add(folded);
  });
  // A path that is also another path's folder cannot be written; compared case-folded, as Windows and macOS do.
  const folders = new Set(files.flatMap((file) => {
    const parts = file.path.toLowerCase().split("/");
    return parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join("/"));
  }));
  const both = files.findIndex((file) => folders.has(file.path.toLowerCase()));
  if (both >= 0) fail(`${label(both)} is both a file and another file's folder`);
  // On Windows and macOS two spellings of one folder name the same folder, so the files would land beside each other
  // under whichever spelling came first, unlike on Linux.
  const spelled = new Map<string, { folder: string; index: number }>();
  files.forEach((file, index) => {
    const parts = file.path.split("/");
    for (let end = 1; end < parts.length; end++) {
      const folder = parts.slice(0, end).join("/");
      const earlier = spelled.get(folder.toLowerCase());
      if (earlier !== undefined && earlier.folder !== folder) fail(`${label(earlier.index)} and ${label(index)} spell one folder in two ways that differ only in case`);
      if (earlier === undefined) spelled.set(folder.toLowerCase(), { folder, index });
    }
  });
}

function parseFindings(value: unknown, review: AiFinding["review"], prompt: string, promptVersion: number): AiFinding[] {
  if (!Array.isArray(value)) fail("findings must be a list");
  if (value.length > REVIEW_REPLY_LIMITS.findings) fail(`more than ${REVIEW_REPLY_LIMITS.findings} findings`);
  return value.map((item, index) => {
    const where = `findings[${index}]`;
    const finding = object(item, where, ["file", "line", "severity", "rule", "message"], ["severity", "rule", "message"]);
    if (finding.severity !== "blocker" && finding.severity !== "warning") fail(`${where} severity must be blocker or warning`);
    if (typeof finding.rule !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(finding.rule) || finding.rule.length > 64) fail(`${where} rule must be a short kebab-case label`);
    const file = finding.file === undefined || finding.file === null ? null : text(finding.file, `${where} file`, 1, 300);
    if (finding.line !== undefined && finding.line !== null && (!Number.isSafeInteger(finding.line) || (finding.line as number) < 1 || (finding.line as number) > 10_000_000)) fail(`${where} line must be a positive whole number`);
    const line = typeof finding.line === "number" ? finding.line : null;
    return { source: "ai", review, prompt, promptVersion, file, line, severity: finding.severity, rule: finding.rule, message: text(finding.message, `${where} message`, 1, REVIEW_REPLY_LIMITS.messageChars) };
  });
}

export function parseSecurityReply(value: unknown, promptVersion: number): { findings: AiFinding[] } {
  const record = object(value, "reply", ["findings"], ["findings"]);
  return { findings: parseFindings(record.findings, "security", "security-review", promptVersion) };
}

export function parseCompatibilityReply(value: unknown, promptVersion: number): { findings: AiFinding[]; agents: CompatibilityNote[] } {
  const record = object(value, "reply", ["agents", "findings"], ["agents"]);
  if (!Array.isArray(record.agents) || record.agents.length > 4) fail("agents must be a list of at most 4");
  const seen = new Set<string>();
  const agents = record.agents.map((item, index) => {
    const where = `agents[${index}]`;
    const note = object(item, where, ["agent", "works", "notes"], ["agent", "works"]);
    if (!["claude", "codex", "antigravity", "grok"].includes(note.agent as string)) fail(`${where} agent must be claude, codex, antigravity or grok`);
    if (seen.has(note.agent as string)) fail(`${where} repeats an agent`);
    seen.add(note.agent as string);
    if (!["yes", "partial", "no"].includes(note.works as string)) fail(`${where} works must be yes, partial or no`);
    const notes = note.notes === undefined ? "" : text(note.notes, `${where} notes`, 0, REVIEW_REPLY_LIMITS.messageChars);
    return { agent: note.agent as AgentId, works: note.works as CompatibilityNote["works"], notes };
  });
  const findings = record.findings === undefined ? [] : parseFindings(record.findings, "compatibility", "compatibility-review", promptVersion);
  return { findings, agents };
}
