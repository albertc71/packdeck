// The Library Organizer: one request that sends bounded skill metadata, never skill files, so an AI can suggest tags
// and point at duplicate or drifted skills. The same audit runs on this computer first, from the fingerprints alone.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { readPlain, routeLeaf, sameEntry } from "./paths.ts";
import { renderPrompt } from "./prompts.ts";
import { parseReplyText, REVIEW_REPLY_LIMITS } from "./replies.ts";
import { frontmatter } from "./skills.ts";
import { PackdeckError } from "./store.ts";
import type { HarnessId } from "./types.ts";

// What one Send carries at most: a request past this many skills or bytes leaves the rest out and says how many.
// The fingerprint limits keep the offline audit from reading far outside a skill or for long.
export const ORGANIZER_LIMITS = {
  skills: 300, descriptionChars: 160, nameChars: 64, tagsPerSkill: 5, groups: 50, tagChars: 32, bytes: 100_000,
  fingerprintFiles: 400, fingerprintBytes: 8 * 1024 * 1024, fingerprintDepth: 8, inventoryEntries: 2000,
};

export interface OrganizerSkill {
  key: string;
  name: string;
  harnesses: string[];
  directory: string;
  boundary?: string;
  tags: string[];
  installed?: { packId: string; relativePath: string; harness: HarnessId };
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

const HEAD_BYTES = 8192;

function descriptionOf(head: Buffer): string {
  return (frontmatter(head.toString("utf8"), "description") ?? "").replace(/\s+/g, " ").trim();
}

function plainHead(file: string, boundary: string): Buffer | null {
  const seen = routeLeaf(file, boundary);
  if (!seen?.isFile() || seen.nlink !== 1n) return null;
  try {
    return readPlain(file, boundary, seen, (fd) => {
      const bytes = Buffer.alloc(HEAD_BYTES);
      let count = 0;
      while (count < bytes.length) {
        const read = fs.readSync(fd, bytes, count, bytes.length - count, null);
        if (!read) break;
        count += read;
      }
      return bytes.subarray(0, count);
    });
  } catch { return null; }
}

const DISCOVERY_SKIP = new Set([".git", "node_modules", ".trash", ".staging"]);
const DISCOVERY_ENTRIES = 20_000;
const DISCOVERY_DEPTH = 24;

// The ordinary Skills view follows links so they can be managed. Outbound requests need a read-only catalog that
// never opens their targets. The walk counts entries even in folders where no skill is found.
export function discoverOrganizerSkills(boundary: string): Array<{ directory: string; name: string; relativePath: string }> {
  const results: Array<{ directory: string; name: string; relativePath: string }> = [];
  let entries = 0;
  const visit = (folder: string, depth: number) => {
    if (depth > DISCOVERY_DEPTH) throw new PackdeckError(`an installed skill root exceeds ${DISCOVERY_DEPTH} folder levels`);
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory()) return;
    let dir: fs.Dir;
    try { dir = fs.opendirSync(folder); } catch { return; }
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) return;
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (++entries > DISCOVERY_ENTRIES) throw new PackdeckError(`an installed skill root exceeds ${DISCOVERY_ENTRIES} entries`);
        if (DISCOVERY_SKIP.has(entry.name)) continue;
        const target = path.join(folder, entry.name);
        if (entry.isDirectory()) visit(target, depth + 1);
        else if (entry.isFile() && entry.name === "SKILL.md") {
          const head = plainHead(target, boundary);
          if (!head) continue;
          results.push({ directory: folder, name: frontmatter(head.toString("utf8"), "name") ?? path.basename(folder), relativePath: path.relative(boundary, folder).split(path.sep).join("/") || "." });
        }
      }
    } finally { dir.closeSync(); }
  };
  visit(boundary, 0);
  return results;
}

function describe(skill: OrganizerSkill): string | null {
  const head = plainHead(path.join(skill.directory, "SKILL.md"), skill.boundary ?? skill.directory);
  return head === null ? null : descriptionOf(head);
}

// A field leaves with local paths replaced first, on the whole decoded text, and only then shortened, so a path cut
// by the limit cannot slip past the screening.
function shown(text: string, home: string, chars: number): string {
  return [...withoutLocalPaths(text.replace(/\s+/g, " ").trim(), home)].slice(0, chars).join("");
}

// One line per skill for Ask's optional library list: name, tags and a short description, screened whole before they
// are shortened, in key order and capped. A skill with a credential in any field is left out.
export function libraryListing(home: string, skills: OrganizerSkill[], limit: number): Array<{ skill: OrganizerSkill; line: string }> {
  const lines: Array<{ skill: OrganizerSkill; line: string }> = [];
  for (const skill of [...skills].sort((a, b) => a.key.localeCompare(b.key))) {
    const whole = describe(skill);
    if (whole === null) continue;
    try { assertNoCredential([skill.name, ...skill.tags, whole].join(" "), "the request"); } catch { continue; }
    const tags = skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)).join(", ");
    lines.push({ skill, line: `${shown(skill.name, home, ORGANIZER_LIMITS.nameChars)}${tags ? ` [${tags}]` : ""}: ${shown(whole, home, ORGANIZER_LIMITS.descriptionChars)}` });
    if (lines.length >= limit) break;
  }
  return lines;
}

// An incomplete inventory cannot contribute a description, fingerprint or target revision from only part of a skill.
function inventory(root: string, boundary = root) {
  const files: string[] = [];
  const directories: string[] = [];
  const observed = new Map<string, fs.BigIntStats>();
  const chunk = Buffer.alloc(64 * 1024);
  let bytes = 0;
  let entries = 0;
  let description = "";
  const walk = (folder: string, depth: number) => {
    if (depth > ORGANIZER_LIMITS.fingerprintDepth) return false;
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory()) return false;
    observed.set(folder, before);
    const dir = fs.opendirSync(folder);
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) return false;
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (++entries > ORGANIZER_LIMITS.inventoryEntries) return false;
        if (entry.name === ".git") continue;
        const full = path.join(folder, entry.name);
        const relative = path.relative(root, full).split(path.sep);
        if (entry.isDirectory()) {
          directories.push(JSON.stringify(relative));
          if (!walk(full, depth + 1)) return false;
          continue;
        }
        if (!entry.isFile()) return false;
        const seen = routeLeaf(full, boundary);
        if (!seen?.isFile() || seen.nlink !== 1n) return false;
        observed.set(full, seen);
        const hash = readPlain(full, boundary, seen, (fd) => {
          const digest = createHash("sha256");
          const head = relative.length === 1 && relative[0] === "SKILL.md" ? Buffer.alloc(HEAD_BYTES) : null;
          let kept = 0;
          for (;;) {
            // Read at most one over-budget byte to distinguish an exact fit from a truncated hash.
            const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, ORGANIZER_LIMITS.fingerprintBytes - bytes + 1), null);
            if (count === 0) break;
            bytes += count;
            if (bytes > ORGANIZER_LIMITS.fingerprintBytes) return null;
            digest.update(chunk.subarray(0, count));
            if (head && kept < head.length) kept += chunk.copy(head, kept, 0, Math.min(count, head.length - kept));
          }
          if (head) description = descriptionOf(head.subarray(0, kept));
          return digest.digest("hex");
        });
        if (!hash) return false;
        files.push(JSON.stringify([relative, hash]));
      }
      return true;
    } finally { dir.closeSync(); }
  };
  try {
    if (!walk(root, 0) || [...observed].some(([file, seen]) => !sameEntry(seen, routeLeaf(file, boundary)))) return null;
    files.sort();
    const fileHashes = files.join("\n");
    const fingerprint = files.length > 0 && files.length <= ORGANIZER_LIMITS.fingerprintFiles ? createHash("sha256").update(fileHashes).digest("hex").slice(0, 16) : "";
    const revision = createHash("sha256").update(JSON.stringify([directories.sort(), files])).digest("hex");
    return { description, fingerprint, revision };
  } catch { return null; }
}

export function boundedFingerprint(root: string): string {
  return inventory(root)?.fingerprint ?? "";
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
  const audited: AuditEntry[] = [];
  let omitted = 0;
  const eligible: OrganizerEntry[] = [];
  for (const skill of sorted) {
    const checked = inventory(skill.directory, skill.boundary);
    audited.push({ key: skill.key, name: skill.name, fingerprint: checked?.fingerprint ?? "" });
    if (!checked) { omitted++; continue; }
    // Check the whole decoded description before shortening it; a cut cannot hide a credential.
    const whole = checked.description;
    try { assertNoCredential(`${skill.name}\n${skill.tags.join("\n")}`, "the request"); } catch { omitted++; continue; }
    let description = shown(whole, home, ORGANIZER_LIMITS.descriptionChars);
    try { assertNoCredential(whole, "the request"); } catch { description = ""; }
    const line: OrganizerLine = {
      id: "",
      name: shown(skill.name, home, ORGANIZER_LIMITS.nameChars),
      agents: [...skill.harnesses].sort(),
      tags: skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)),
      description,
      fingerprint: checked.fingerprint,
    };
    try { assertNoCredential(JSON.stringify(line), "the request"); } catch { omitted++; continue; }
    eligible.push({ line, key: skill.key, directory: skill.directory, name: skill.name, tags: skill.tags, revision: checked.revision });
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
