// The Library Organizer: one request that sends bounded skill metadata, never skill files, so an AI can suggest tags
// and point at duplicate or drifted skills. The same audit runs on this computer first, from the fingerprints alone.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { renderPrompt } from "./prompts.ts";
import { parseReplyText, REVIEW_REPLY_LIMITS } from "./replies.ts";
import { fingerprint, frontmatter } from "./skills.ts";
import { PackdeckError } from "./store.ts";

// What one Send carries at most: a request past this many skills leaves the rest out and says how many.
export const ORGANIZER_LIMITS = { skills: 300, descriptionChars: 160, tagsPerSkill: 5, groups: 50, tagChars: 32 };

export interface OrganizerSkill {
  key: string;
  name: string;
  harnesses: string[];
  directory: string;
  tags: string[];
}

export interface OrganizerLine {
  key: string;
  name: string;
  agents: string[];
  tags: string[];
  description: string;
  // The first 16 hex digits of the sha256 over every file's own sha256 and path, so equal files give equal values.
  fingerprint: string;
}

export interface AuditGroup {
  keys: string[];
  why: string;
}

export interface OrganizerRequest {
  kind: "organize";
  prompt: { id: "organize"; version: number; text: string };
  sha256: string;
  bytes: number;
  skills: number;
  // The key of each skill the request carries; a reply may name only these.
  keys: string[];
  // Skills left out of this request because of the limit or a credential in their line.
  omitted: number;
  audit: { duplicates: AuditGroup[]; drift: AuditGroup[] };
}

function describe(directory: string): string {
  let head = "";
  try {
    const fd = fs.openSync(path.join(directory, "SKILL.md"), "r");
    try {
      const buffer = Buffer.alloc(8192);
      head = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
  const text = (frontmatter(head, "description") ?? "").replace(/\s+/g, " ").trim();
  return [...text].slice(0, ORGANIZER_LIMITS.descriptionChars).join("");
}

// The lines are built from the skills in key order, so the same library always renders the same request.
export function organizerLines(home: string, skills: OrganizerSkill[]): { lines: OrganizerLine[]; omitted: number } {
  const sorted = [...skills].sort((a, b) => a.key.localeCompare(b.key));
  const lines: OrganizerLine[] = [];
  let omitted = 0;
  for (const skill of sorted) {
    if (lines.length >= ORGANIZER_LIMITS.skills) { omitted++; continue; }
    const line: OrganizerLine = {
      key: skill.key,
      name: skill.name,
      agents: [...skill.harnesses].sort(),
      tags: skill.tags,
      description: withoutLocalPaths(describe(skill.directory), home),
      fingerprint: fingerprint([skill.directory]).hash.slice(0, 16),
    };
    // A credential in a description leaves the description out; one in any other field leaves the skill out.
    try { assertNoCredential(JSON.stringify(line), "the request"); } catch {
      line.description = "";
      try { assertNoCredential(JSON.stringify(line), "the request"); } catch { omitted++; continue; }
    }
    lines.push(line);
  }
  return { lines, omitted };
}

// Offline duplicate and drift groups from the lines alone: the same fingerprint is a duplicate, the same name with
// different fingerprints is drift.
export function localAudit(lines: OrganizerLine[]): OrganizerRequest["audit"] {
  const group = (by: (line: OrganizerLine) => string) => {
    const groups = new Map<string, OrganizerLine[]>();
    for (const line of lines) groups.set(by(line), [...(groups.get(by(line)) ?? []), line]);
    return groups;
  };
  const duplicates = [...group((line) => line.fingerprint)].filter(([, items]) => items.length > 1)
    .map(([, items]) => ({ keys: items.map((item) => item.key), why: `Identical files under ${[...new Set(items.map((item) => item.name))].join(", ")}` }));
  const drift = [...group((line) => line.name)].filter(([, items]) => new Set(items.map((item) => item.fingerprint)).size > 1)
    .map(([name, items]) => ({ keys: items.map((item) => item.key), why: `${name} has ${new Set(items.map((item) => item.fingerprint)).size} different versions` }));
  return { duplicates, drift };
}

export function organizerRequest(home: string, skills: OrganizerSkill[]): OrganizerRequest {
  const { lines, omitted } = organizerLines(home, skills);
  if (lines.length === 0) throw new PackdeckError("the library has no skills to organize");
  const rendered = renderPrompt("organize", { skills: lines.map((line) => JSON.stringify(line)).join("\n") });
  const text = visible(rendered.text);
  assertNoCredential(text, "the request");
  return {
    kind: "organize",
    prompt: { id: "organize", version: rendered.version, text },
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
    skills: lines.length,
    keys: lines.map((line) => line.key),
    omitted,
    audit: localAudit(lines),
  };
}

export interface OrganizerReply {
  tags: Array<{ key: string; add: string[] }>;
  duplicates: AuditGroup[];
  drift: AuditGroup[];
}

function fail(message: string): never {
  throw new PackdeckError(`invalid reply: ${message}`);
}

function only(value: unknown, where: string, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object`);
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !keys.includes(key))) fail(`${where} has a key other than ${keys.join(", ")}`);
  for (const key of keys) if (!(key in record)) fail(`${where} needs ${key}`);
  return record;
}

function list(value: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(`${where} must be a list`);
  if (value.length > max) fail(`${where} has more than ${max} entries`);
  return value;
}

// Strict like every reply: one JSON object, only the three keys, and only keys that were in the request. A refusal
// never repeats the reply's own words.
export function parseOrganizerReply(raw: unknown, validKeys: ReadonlySet<string>): OrganizerReply {
  const value = typeof raw === "string" || Buffer.isBuffer(raw) ? parseReplyText(raw, REVIEW_REPLY_LIMITS.replyBytes) : parseReplyText(JSON.stringify(raw) ?? "", REVIEW_REPLY_LIMITS.replyBytes);
  const reply = only(value, "the reply", ["tags", "duplicates", "drift"]);
  const key = (item: unknown, where: string): string => {
    if (typeof item !== "string" || !validKeys.has(item)) fail(`${where} names a skill that was not in the request`);
    return item;
  };
  const tags = list(reply.tags, "tags", ORGANIZER_LIMITS.skills).map((entry, index) => {
    const row = only(entry, `tags[${index}]`, ["key", "add"]);
    const add = list(row.add, `tags[${index}].add`, ORGANIZER_LIMITS.tagsPerSkill).map((tag) => {
      if (typeof tag !== "string" || !new RegExp(`^[a-z0-9][a-z0-9-]{0,${ORGANIZER_LIMITS.tagChars - 1}}$`).test(tag)) fail(`tags[${index}].add holds a tag that is not lowercase letters, digits and hyphens`);
      return tag;
    });
    return { key: key(row.key, `tags[${index}]`), add: [...new Set(add)] };
  });
  const groups = (name: "duplicates" | "drift"): AuditGroup[] => list(reply[name], name, ORGANIZER_LIMITS.groups).map((entry, index) => {
    const row = only(entry, `${name}[${index}]`, ["keys", "why"]);
    const keys = [...new Set(list(row.keys, `${name}[${index}].keys`, ORGANIZER_LIMITS.skills).map((item) => key(item, `${name}[${index}]`)))];
    if (keys.length < 2) fail(`${name}[${index}] needs at least two skills`);
    if (typeof row.why !== "string" || row.why.length < 1 || row.why.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(row.why)) fail(`${name}[${index}].why must be 1 to 300 characters of text`);
    return { keys, why: row.why };
  });
  return { tags, duplicates: groups("duplicates"), drift: groups("drift") };
}
