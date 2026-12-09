// The Library Organizer: one request that sends bounded skill metadata, never skill files, so an AI can suggest tags
// and point at duplicate or drifted skills. The same audit runs on this computer first, from the fingerprints alone.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { renderPrompt } from "./prompts.ts";
import { parseReplyText, REVIEW_REPLY_LIMITS } from "./replies.ts";
import { frontmatter } from "./skills.ts";
import { PackdeckError } from "./store.ts";

// What one Send carries at most: a request past this many skills or bytes leaves the rest out and says how many.
// The fingerprint limits keep the offline audit from reading far outside a skill or for long.
export const ORGANIZER_LIMITS = {
  skills: 300, descriptionChars: 160, nameChars: 64, tagsPerSkill: 5, groups: 50, tagChars: 32, bytes: 100_000,
  fingerprintFiles: 400, fingerprintBytes: 8 * 1024 * 1024, fingerprintDepth: 8,
};

export interface OrganizerSkill {
  key: string;
  name: string;
  harnesses: string[];
  directory: string;
  tags: string[];
}

export interface OrganizerLine {
  // Local to this request, so a skill's pack-relative key and folder names never leave.
  id: string;
  name: string;
  agents: string[];
  tags: string[];
  description: string;
  // The first 16 hex digits of the sha256 over every file's own sha256 and path, so equal files give equal values.
  // Empty when the skill could not be read completely inside its own folder; such a skill is left out of the audit.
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
  // What the ids stand for here: each target's key, folder, name, tags, fingerprint and exact revision. The row ids
  // digest the same facts, so a look-alike changes sha256 as well; Check, Send and Apply compare this one.
  snapshot: string;
  bytes: number;
  skills: number;
  // The key of each skill the request carries, in line order; a reply may name only their ids.
  keys: string[];
  // Each line's request-local id and the key it stands for.
  ids: Record<string, string>;
  // Skills left out of this request because of a limit or a credential in their line.
  omitted: number;
  // Skills of the whole library whose files could not be read completely, so the audit leaves them out.
  unaudited: number;
  // The library's skill count, and which batch of it this request carries (0-based) out of how many.
  total: number;
  page: number;
  pages: number;
  audit: { duplicates: AuditGroup[]; drift: AuditGroup[] };
}

function describe(directory: string): string {
  let head = "";
  try {
    // A linked SKILL.md or folder could point outside the skill, so it gives no description, as it gives no fingerprint.
    const file = path.join(directory, "SKILL.md");
    if (fs.lstatSync(directory).isSymbolicLink() || !fs.lstatSync(file).isFile()) return "";
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(8192);
      head = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
  return (frontmatter(head, "description") ?? "").replace(/\s+/g, " ").trim();
}

// A field leaves with local paths replaced first, on the whole decoded text, and only then shortened, so a path cut
// by the limit cannot slip past the screening.
function shown(text: string, home: string, chars: number): string {
  return [...withoutLocalPaths(text.replace(/\s+/g, " ").trim(), home)].slice(0, chars).join("");
}

// One line per skill for Ask's optional library list: name, tags and a short description, screened whole before they
// are shortened, in key order and capped. A skill with a credential in any field is left out.
export function libraryListing(home: string, skills: OrganizerSkill[], limit: number): string[] {
  const lines: string[] = [];
  for (const skill of [...skills].sort((a, b) => a.key.localeCompare(b.key))) {
    const whole = describe(skill.directory);
    try { assertNoCredential([skill.name, ...skill.tags, whole].join(" "), "the request"); } catch { continue; }
    const tags = skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)).join(", ");
    lines.push(`${shown(skill.name, home, ORGANIZER_LIMITS.nameChars)}${tags ? ` [${tags}]` : ""}: ${shown(whole, home, ORGANIZER_LIMITS.descriptionChars)}`);
    if (lines.length >= limit) break;
  }
  return lines;
}

// The first 16 hex digits of the sha256 over each file's own sha256 and path, read inside the skill folder only: a
// link, an unreadable entry or a skill past the limits gives "" so the audit leaves it out instead of treating it as
// an empty skill. The reads are bounded by the bytes actually read.
export function boundedFingerprint(root: string): string {
  const lines: string[] = [];
  let bytes = 0;
  const visit = (folder: string, depth: number): boolean => {
    if (depth > ORGANIZER_LIMITS.fingerprintDepth) return false;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return false; }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) { if (!visit(file, depth + 1)) return false; continue; }
      if (!entry.isFile()) return false;
      try {
        if (lines.length >= ORGANIZER_LIMITS.fingerprintFiles) return false;
        const read = hashBounded(file, ORGANIZER_LIMITS.fingerprintBytes - bytes);
        if (read === null) return false;
        bytes += read.bytes;
        lines.push(`${read.hash}  ${path.relative(root, file).replaceAll("\\", "/")}`);
      } catch { return false; }
    }
    return true;
  };
  try { if (!fs.lstatSync(root).isDirectory() || !visit(root, 0)) return ""; } catch { return ""; }
  if (lines.length === 0) return "";
  return createHash("sha256").update(lines.sort().join("\n")).digest("hex").slice(0, 16);
}

// Hashes a file in small chunks and answers null when it holds more than `limit` bytes, so the limit counts bytes
// actually read and not the size a stat reported before the read, and no read holds more than one chunk in memory.
const chunk = Buffer.alloc(64 * 1024);
function hashBounded(file: string, limit: number): { hash: string; bytes: number } | null {
  const fd = fs.openSync(file, "r");
  try {
    const hash = createHash("sha256");
    let total = 0;
    for (;;) {
      // The last read asks for no more than the remaining budget plus one byte, so a file past the limit is seen as such
      // without reading a whole chunk beyond it.
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit - total + 1), null);
      if (n === 0) break;
      total += n;
      if (total > limit) return null;
      hash.update(chunk.subarray(0, n));
    }
    return { hash: hash.digest("hex"), bytes: total };
  } finally { fs.closeSync(fd); }
}

// A walk that follows no link and hashes every file's content with its exact path components, within the
// fingerprint's byte and depth limits and an entry limit. It answers "" when the root is a link or any part could not
// be read in full (a link inside, an unreadable folder, a walk past a limit), because an equal digest of part of a
// skill proves nothing about the rest.
export function treeRevision(root: string): string {
  const parts: string[] = [];
  let complete = true;
  let bytes = 0;
  const visit = (folder: string, depth: number) => {
    if (depth > ORGANIZER_LIMITS.fingerprintDepth) { complete = false; return; }
    let names: string[];
    try { names = fs.readdirSync(folder).sort(); } catch { complete = false; return; }
    for (const name of names) {
      if (name === ".git") continue;
      if (parts.length >= 2000) { complete = false; return; }
      const file = path.join(folder, name);
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isDirectory() && !stat.isFile()) { complete = false; return; }
        const components = path.relative(root, file).split(path.sep);
        if (stat.isDirectory()) { parts.push(JSON.stringify([components, "directory"])); visit(file, depth + 1); continue; }
        const read = hashBounded(file, ORGANIZER_LIMITS.fingerprintBytes - bytes);
        if (read === null) { complete = false; return; }
        bytes += read.bytes;
        parts.push(JSON.stringify([components, "file", read.hash]));
      } catch { complete = false; return; }
      if (!complete) return;
    }
  };
  try { if (!fs.lstatSync(root).isDirectory()) return ""; } catch { return ""; }
  visit(root, 0);
  return complete ? createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 16) : "";
}

// The lines are built from the skills in key order, so the same library always renders the same request. A library
// larger than one request is read in batches: eligible skills are split in key order by count and by the bytes of the
// rendered prompt, so every eligible skill is in exactly one batch, and the offline audit always covers every skill.
// Each batch numbers its own ids with the batch in them, so a reply to another batch names ids this one lacks.
export interface AuditEntry { key: string; name: string; fingerprint: string }
const ID_SCOPE = 16;
type OrganizerEntry = { line: OrganizerLine; key: string; directory: string; name: string; tags: string[]; revision: string };

export function organizerLines(home: string, skills: OrganizerSkill[], page = 0): { entries: OrganizerEntry[]; omitted: number; audited: AuditEntry[]; total: number; pages: number } {
  const sorted = [...skills].sort((a, b) => a.key.localeCompare(b.key));
  const prints = new Map(sorted.map((skill) => [skill.key, boundedFingerprint(skill.directory)]));
  const audited = sorted.map((skill) => ({ key: skill.key, name: skill.name, fingerprint: prints.get(skill.key)! }));
  let omitted = 0;
  const eligible: OrganizerEntry[] = [];
  for (const skill of sorted) {
    // Credentials are looked for in the whole decoded fields, read once, before they are shortened, so a cut cannot
    // hide one. One in the description leaves the description out; one in any other field leaves the skill out.
    const whole = describe(skill.directory);
    try { assertNoCredential(`${skill.name}\n${skill.tags.join("\n")}`, "the request"); } catch { omitted++; continue; }
    let description = shown(whole, home, ORGANIZER_LIMITS.descriptionChars);
    try { assertNoCredential(whole, "the request"); } catch { description = ""; }
    const line: OrganizerLine = {
      id: "",
      name: shown(skill.name, home, ORGANIZER_LIMITS.nameChars),
      agents: [...skill.harnesses].sort(),
      tags: skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)),
      description,
      fingerprint: prints.get(skill.key)!,
    };
    try { assertNoCredential(JSON.stringify(line), "the request"); } catch { omitted++; continue; }
    // Every target is bound by an exact local revision of its whole tree, separate from the short outbound fingerprint,
    // which hashes the same files but is only a similarity hint. A tree that cannot be read in full has no revision to
    // bind a review to, so it is not sent or tagged.
    const revision = treeRevision(skill.directory);
    if (revision === "") { omitted++; continue; }
    eligible.push({ line, key: skill.key, directory: skill.directory, name: skill.name, tags: skill.tags, revision });
  }
  const envelope = Buffer.byteLength(renderPrompt("organize", { skills: "" }).text, "utf8");
  // Each row is measured with the id it will carry, and the prompt around the rows is counted once per batch, so a row
  // that would overflow starts the next batch instead of being dropped.
  const batches: OrganizerEntry[][] = [[]];
  let bytes = envelope;
  for (const entry of eligible) {
    let current = batches[batches.length - 1];
    let size = Buffer.byteLength(visible(JSON.stringify({ ...entry.line, id: `b${batches.length}-${"0".repeat(ID_SCOPE)}s${current.length + 1}` })), "utf8") + 1;
    if (current.length > 0 && (current.length >= ORGANIZER_LIMITS.skills || bytes + size > ORGANIZER_LIMITS.bytes)) {
      batches.push([]); bytes = envelope; current = batches[batches.length - 1];
      size = Buffer.byteLength(visible(JSON.stringify({ ...entry.line, id: `b${batches.length}-${"0".repeat(ID_SCOPE)}s1` })), "utf8") + 1;
    }
    current.push(entry);
    bytes += size;
  }
  const pages = batches.length;
  if (!Number.isInteger(page) || page < 0 || page >= pages) throw new PackdeckError(`this library has ${pages} batch${pages === 1 ? "" : "es"} of skills; batch ${page + 1} does not exist`);
  // A row id carries a digest of the whole reviewed batch: each target's key, folder, revision and fingerprint and every
  // field shown for it. A reply written for another page, or for this page before a tag edit, a replaced target or a
  // changed row, names ids this request does not have instead of landing on different skills.
  const scope = createHash("sha256").update(JSON.stringify(batches[page].map((entry) => [entry.key, entry.directory, entry.revision, entry.line.fingerprint, entry.name, entry.tags, entry.line.name, entry.line.agents, entry.line.tags, entry.line.description]))).digest("hex").slice(0, ID_SCOPE);
  const entries = batches[page].map((entry, index) => ({ ...entry, line: { ...entry.line, id: `b${page + 1}-${scope}s${index + 1}` } }));
  return { entries, omitted, audited, total: sorted.length, pages };
}

// Offline duplicate and drift groups over the whole library from fingerprints alone: the same fingerprint is a
// duplicate, the same name with different fingerprints is drift. A skill with no fingerprint is left out.
export function localAudit(all: AuditEntry[]): OrganizerRequest["audit"] {
  const entries = all.filter((entry) => entry.fingerprint !== "");
  const group = (by: (entry: AuditEntry) => string) => {
    const groups = new Map<string, AuditEntry[]>();
    for (const entry of entries) groups.set(by(entry), [...(groups.get(by(entry)) ?? []), entry]);
    return groups;
  };
  const duplicates = [...group((entry) => entry.fingerprint)].filter(([, items]) => items.length > 1)
    .map(([, items]) => ({ keys: items.map((item) => item.key), why: `Identical files under ${[...new Set(items.map((item) => item.name))].join(", ")}` }));
  const drift = [...group((entry) => entry.name)].filter(([, items]) => new Set(items.map((item) => item.fingerprint)).size > 1)
    .map(([name, items]) => ({ keys: items.map((item) => item.key), why: `${name} has ${new Set(items.map((item) => item.fingerprint)).size} different versions` }));
  return { duplicates, drift };
}

export function organizerRequest(home: string, skills: OrganizerSkill[], page = 0): OrganizerRequest {
  const { entries, omitted, audited, total, pages } = organizerLines(home, skills, page);
  // With nothing to send (an empty library, or every skill left out), the request is empty and the whole-library audit
  // is still returned; Send and Check refuse an empty request.
  // The limit is on the whole prompt as it is sent, so lines are dropped from the end until the rendered text fits.
  const render = () => renderPrompt("organize", { skills: entries.map((entry) => JSON.stringify(entry.line)).join("\n") });
  let rendered = render();
  let cut = 0;
  while (entries.length > 1 && Buffer.byteLength(visible(rendered.text), "utf8") > ORGANIZER_LIMITS.bytes) { entries.pop(); cut++; rendered = render(); }
  const text = entries.length === 0 ? "" : visible(rendered.text);
  if (Buffer.byteLength(text, "utf8") > ORGANIZER_LIMITS.bytes) throw new PackdeckError("the request is larger than the limit even for one skill");
  assertNoCredential(text, "the request");
  return {
    kind: "organize",
    prompt: { id: "organize", version: rendered.version, text },
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
    skills: entries.length,
    snapshot: createHash("sha256").update(entries.map((entry) => JSON.stringify([entry.key, entry.directory, entry.line.fingerprint, entry.revision, entry.name, entry.tags])).join("\n")).digest("hex"),
    keys: entries.map((entry) => entry.key),
    ids: Object.fromEntries(entries.map((entry) => [entry.line.id, entry.key])),
    omitted: omitted + cut,
    unaudited: audited.filter((entry) => entry.fingerprint === "").length,
    audit: localAudit(audited),
    total,
    page,
    pages,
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
export function parseOrganizerReply(raw: unknown, ids: Readonly<Record<string, string>>): OrganizerReply {
  const value = typeof raw === "string" || Buffer.isBuffer(raw) ? parseReplyText(raw, REVIEW_REPLY_LIMITS.replyBytes) : parseReplyText(JSON.stringify(raw) ?? "", REVIEW_REPLY_LIMITS.replyBytes);
  const reply = only(value, "the reply", ["tags", "duplicates", "drift"]);
  // The reply names request-local ids; the result names the skills' keys.
  const key = (item: unknown, where: string): string => {
    if (typeof item !== "string" || !Object.hasOwn(ids, item)) fail(`${where} names a skill that was not in the request`);
    return ids[item];
  };
  const named = new Set<string>();
  const tags = list(reply.tags, "tags", ORGANIZER_LIMITS.skills).map((entry, index) => {
    const row = only(entry, `tags[${index}]`, ["id", "add"]);
    if (typeof row.id === "string") { if (named.has(row.id)) fail(`tags[${index}] names a skill twice`); named.add(row.id); }
    const add = list(row.add, `tags[${index}].add`, ORGANIZER_LIMITS.tagsPerSkill).map((tag) => {
      if (typeof tag !== "string" || !new RegExp(`^[a-z0-9][a-z0-9-]{0,${ORGANIZER_LIMITS.tagChars - 1}}$`).test(tag)) fail(`tags[${index}].add holds a tag that is not lowercase letters, digits and hyphens`);
      return tag;
    });
    return { key: key(row.id, `tags[${index}]`), add: [...new Set(add)] };
  });
  const groups = (name: "duplicates" | "drift"): AuditGroup[] => list(reply[name], name, ORGANIZER_LIMITS.groups).map((entry, index) => {
    const row = only(entry, `${name}[${index}]`, ["ids", "why"]);
    const keys = [...new Set(list(row.ids, `${name}[${index}].ids`, ORGANIZER_LIMITS.skills).map((item) => key(item, `${name}[${index}]`)))];
    if (keys.length < 2) fail(`${name}[${index}] needs at least two skills`);
    if (typeof row.why !== "string" || row.why.length < 1 || row.why.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(row.why)) fail(`${name}[${index}].why must be 1 to 300 characters of text`);
    return { keys, why: row.why };
  });
  return { tags, duplicates: groups("duplicates"), drift: groups("drift") };
}
