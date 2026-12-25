// The Library Organizer: one request that sends bounded skill metadata, never skill files, so an AI can suggest tags
// and point at duplicate or drifted skills. The same audit runs on this computer first, from the fingerprints alone.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { ambiguousPathIn, assertNoCredential, visible, withoutLocalPaths } from "./draft-requests.ts";
import { readPlain, readPlainYielding, routeLeaf, sameEntry } from "./paths.ts";
import { renderPrompt, type PromptCopies } from "./prompts.ts";
import { parseReplyText, REVIEW_REPLY_LIMITS } from "./replies.ts";
import { frontmatter } from "./skills.ts";
import { SKILL_MD_BYTES } from "./front-matter.ts";
import { PackdeckError } from "./store.ts";
import { stopReason } from "./sign-in.ts";
import { atomicWrite, atomicWriteYielding } from "./transaction.ts";
import type { HarnessId } from "./types.ts";

// What one Send can carry; additional eligible skills go into another batch.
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
  sourceRoot?: import("./import-draft.ts").StudioSource;
  auditOnly?: boolean;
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
  sendSystem?: { version: number; text: string };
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
  incompleteRoots: string[];
}

function metadataOf(head: Buffer, directory: string) {
  const text = head.toString("utf8");
  return {
    name: frontmatter(text, "name") ?? path.basename(directory),
    description: (frontmatter(text, "description") ?? "").replace(/\s+/g, " ").trim(),
  };
}

export function inventoryPause(signal?: AbortSignal) {
  let nextTurn = performance.now() + 12;
  return async () => {
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    if (performance.now() < nextTurn) return;
    await yieldTurn();
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    nextTurn = performance.now() + 12;
  };
}

function plainHead(file: string, boundary: string, seen: fs.BigIntStats): Buffer | null {
  try {
    return readPlain(file, boundary, seen, (fd) => {
      const bytes = Buffer.alloc(Math.min(SKILL_MD_BYTES, Number(seen.size)));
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

const DISCOVERY_SKIP = new Set([".git", "node_modules", ".trash", ".staging", ".packdeck-move"]);
const DISCOVERY_ENTRIES = 20_000;
const DISCOVERY_DEPTH = 24;

// The ordinary Skills view follows links so they can be managed. Outbound requests need a read-only catalog that
// never opens their targets. The walk counts entries even in folders where no skill is found.
export async function discoverOrganizerSkills(boundary: string, pause: () => Promise<void>) {
  const results: Array<{ directory: string; relativePath: string }> = [];
  let entries = 0, incomplete = false;
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (depth > DISCOVERY_DEPTH) { incomplete = true; return; }
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory()) return;
    let dir: fs.Dir;
    try { dir = fs.opendirSync(folder); } catch { incomplete = true; return; }
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) { incomplete = true; return; }
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        await pause();
        if (++entries > DISCOVERY_ENTRIES) { incomplete = true; return; }
        if (DISCOVERY_SKIP.has(entry.name)) continue;
        const target = path.join(folder, entry.name);
        if (entry.isDirectory()) await visit(target, depth + 1);
        else if (entry.isFile() && entry.name === "SKILL.md" && routeLeaf(target, boundary)?.isFile()) {
          results.push({ directory: folder, relativePath: path.relative(boundary, folder).split(path.sep).join("/") || "." });
        }
        if (entries > DISCOVERY_ENTRIES) return;
      }
    } finally { dir.closeSync(); }
  };
  await visit(boundary, 0);
  return { results, incomplete };
}

// A field leaves with local paths replaced first, on the whole decoded text, and only then shortened, so a path cut
// by the limit cannot slip past the screening.
function shown(text: string, home: string, chars: number): string {
  if (ambiguousPathIn(text)) return "";
  return [...withoutLocalPaths(text.replace(/\s+/g, " ").trim(), home)].slice(0, chars).join("");
}

// One line per skill for Ask's optional library list: name, tags and a short description, screened whole before they
// are shortened, in key order and capped. A skill with a credential in any field is left out.
export async function libraryListing(home: string, skills: OrganizerSkill[], limit: number, pause: () => Promise<void>) {
  const lines: Array<{ skill: OrganizerSkill; line: string; file: fs.BigIntStats }> = [];
  for (const skill of [...skills].sort((a, b) => a.key.localeCompare(b.key))) {
    await pause();
    const boundary = skill.boundary ?? skill.directory;
    const skillMd = path.join(skill.directory, "SKILL.md");
    const file = routeLeaf(skillMd, boundary);
    if (!file?.isFile() || file.nlink !== 1n) continue;
    const head = plainHead(skillMd, boundary, file);
    if (head === null) continue;
    const { name, description } = metadataOf(head, skill.directory);
    try { assertNoCredential([name, ...skill.tags, description].join(" "), "the request"); } catch { continue; }
    const tags = skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)).join(", ");
    lines.push({ skill: { ...skill, name }, file, line: `${shown(name, home, ORGANIZER_LIMITS.nameChars)}${tags ? ` [${tags}]` : ""}: ${shown(description, home, ORGANIZER_LIMITS.descriptionChars)}` });
    if (lines.length >= limit) break;
  }
  return lines;
}

// An incomplete inventory cannot contribute a description, fingerprint or target revision from only part of a skill.
async function inventory(root: string, boundary = root, pause = inventoryPause(), signal?: AbortSignal) {
  const files: string[] = [];
  const directories: string[] = [];
  const observed = new Map<string, fs.BigIntStats>();
  const chunk = Buffer.alloc(64 * 1024);
  let bytes = 0;
  let entries = 0;
  let metadata: ReturnType<typeof metadataOf> | undefined;
  const walk = async (folder: string, depth: number): Promise<boolean> => {
    if (depth > ORGANIZER_LIMITS.fingerprintDepth) return false;
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory()) return false;
    observed.set(folder, before);
    const dir = fs.opendirSync(folder);
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) return false;
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        await pause();
        if (++entries > ORGANIZER_LIMITS.inventoryEntries) return false;
        if (entry.name === ".git") continue;
        const full = path.join(folder, entry.name);
        const relative = path.relative(root, full).split(path.sep);
        if (entry.isDirectory()) {
          directories.push(JSON.stringify(relative));
          if (!await walk(full, depth + 1)) return false;
          continue;
        }
        if (!entry.isFile()) return false;
        const seen = routeLeaf(full, boundary);
        if (!seen?.isFile() || seen.nlink !== 1n) return false;
        observed.set(full, seen);
        const hash = await readPlainYielding(full, boundary, seen, async (fd) => {
          const digest = createHash("sha256");
          const head = relative.length === 1 && relative[0] === "SKILL.md" ? Buffer.alloc(Math.min(SKILL_MD_BYTES, Number(seen.size))) : null;
          let kept = 0;
          for (;;) {
            await pause();
            // Read at most one over-budget byte to distinguish an exact fit from a truncated hash.
            const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, ORGANIZER_LIMITS.fingerprintBytes - bytes + 1), null);
            if (count === 0) break;
            bytes += count;
            if (bytes > ORGANIZER_LIMITS.fingerprintBytes) return null;
            digest.update(chunk.subarray(0, count));
            if (head && kept < head.length) kept += chunk.copy(head, kept, 0, Math.min(count, head.length - kept));
          }
          if (head) metadata = metadataOf(head.subarray(0, kept), root);
          return digest.digest("hex");
        });
        if (!hash) return false;
        files.push(JSON.stringify([relative, hash]));
      }
      return true;
    } finally { dir.closeSync(); }
  };
  try {
    if (!await walk(root, 0)) return null;
    const checkAfterYielding = async () => {
      for (const [file, seen] of observed) {
        await pause();
        if (!sameEntry(seen, routeLeaf(file, boundary))) return false;
      }
      return true;
    };
    if (!await checkAfterYielding()) return null;
    // The root's route covers the ancestors outside this skill. Inside it, observed paths are in parent-first order.
    const checkNow = () => {
      if (!sameEntry(observed.get(root)!, routeLeaf(root, boundary))) return false;
      for (const [file, seen] of observed) {
        if (file === root) continue;
        if (!sameEntry(seen, fs.lstatSync(file, { bigint: true, throwIfNoEntry: false }) ?? null)) return false;
      }
      return true;
    };
    files.sort();
    const fileHashes = files.join("\n");
    const fingerprint = files.length > 0 && files.length <= ORGANIZER_LIMITS.fingerprintFiles ? createHash("sha256").update(fileHashes).digest("hex").slice(0, 16) : "";
    const identities = [...observed].map(([file, seen]) => JSON.stringify([path.relative(root, file).split(path.sep), String(seen.dev), String(seen.ino)])).sort();
    const revision = createHash("sha256").update(JSON.stringify([directories.sort(), files, identities])).digest("hex");
    return { metadata, fingerprint, revision, checkAfterYielding, checkNow, entries: observed.size };
  } catch {
    if (signal?.aborted) throw stopReason(signal, "Send cancelled");
    return null;
  }
}

export async function boundedFingerprint(root: string): Promise<string> {
  return (await inventory(root))?.fingerprint ?? "";
}

// The lines are built from the skills in key order, so the same library always renders the same request. A library
// larger than one request is read in batches: eligible skills are split in key order by count and by the bytes of the
// rendered prompt, so every eligible skill is in exactly one batch, and the offline audit always covers every skill.
// Each batch numbers its own ids with the batch in them, so a reply to another batch names ids this one lacks.
export interface AuditEntry { key: string; name: string; fingerprint: string }
const ID_SCOPE = 16;
// One full skill must fit. The cap keeps the last, non-yielding metadata check small even in a wide library.
const BATCH_ENTRIES = ORGANIZER_LIMITS.inventoryEntries + 1;
type OrganizerEntry = { line: OrganizerLine; key: string; directory: string; name: string; tags: string[]; revision: string; entries: number };

function taggingEntry(home: string, skill: OrganizerSkill, checked: Awaited<ReturnType<typeof inventory>>): OrganizerEntry | null {
  if (skill.auditOnly || !checked?.metadata || !skill.key || skill.key.trim() !== skill.key) return null;
  const { name, description: whole } = checked.metadata;
  try { assertNoCredential(`${name}\n${skill.tags.join("\n")}`, "the request"); } catch { return null; }
  let description = shown(whole, home, ORGANIZER_LIMITS.descriptionChars);
  // Screen the complete decoded field, not just the prefix that will leave the computer.
  try { assertNoCredential(whole, "the request"); } catch { description = ""; }
  const line: OrganizerLine = {
    id: "",
    name: shown(name, home, ORGANIZER_LIMITS.nameChars),
    agents: [...skill.harnesses].sort(),
    tags: skill.tags.slice(0, 10).map((tag) => shown(tag, home, ORGANIZER_LIMITS.tagChars)),
    description,
    fingerprint: checked.fingerprint,
  };
  try { assertNoCredential(JSON.stringify(line), "the request"); } catch { return null; }
  return { line, key: skill.key, directory: skill.directory, name, tags: skill.tags, revision: checked.revision, entries: checked.entries };
}

async function organizerLines(home: string, skills: OrganizerSkill[], page: number, pause: () => Promise<void>, copies: PromptCopies) {
  const sorted = [...skills].sort((a, b) => a.key.localeCompare(b.key));
  const audited: AuditEntry[] = [];
  let omitted = 0;
  const eligible: OrganizerEntry[] = [];
  for (const skill of sorted) {
    await pause();
    const checked = await inventory(skill.directory, skill.boundary, pause);
    audited.push({ key: skill.key, name: checked?.metadata?.name ?? skill.name, fingerprint: checked?.metadata ? checked.fingerprint : "" });
    const entry = taggingEntry(home, skill, checked);
    if (entry) eligible.push(entry);
    else omitted++;
  }
  const envelope = Buffer.byteLength(visible(renderPrompt("organize", { skills: "" }, copies).text), "utf8");
  // Each row is measured with the id it will carry, and the prompt around the rows is counted once per batch, so a row
  // that would overflow starts the next batch instead of being dropped.
  const batches: OrganizerEntry[][] = [[]];
  let bytes = envelope;
  let observed = 0;
  for (const entry of eligible) {
    await pause();
    let current = batches[batches.length - 1];
    let size = Buffer.byteLength(visible(JSON.stringify({ ...entry.line, id: `b${batches.length}-${"0".repeat(ID_SCOPE)}s${current.length + 1}` })), "utf8") + 1;
    if (current.length > 0 && (current.length >= ORGANIZER_LIMITS.skills || bytes + size > ORGANIZER_LIMITS.bytes || observed + entry.entries > BATCH_ENTRIES)) {
      batches.push([]); bytes = envelope; observed = 0; current = batches[batches.length - 1];
      size = Buffer.byteLength(visible(JSON.stringify({ ...entry.line, id: `b${batches.length}-${"0".repeat(ID_SCOPE)}s1` })), "utf8") + 1;
    }
    current.push(entry);
    bytes += size;
    observed += entry.entries;
  }
  const pages = batches.length;
  if (!Number.isInteger(page) || page < 0 || page >= pages) throw new PackdeckError(`this library has ${pages} batch${pages === 1 ? "" : "es"} of skills; batch ${page + 1} does not exist`, "INVALID_USAGE");
  // A row id carries a digest of the whole reviewed batch: each target's key, folder, revision and fingerprint and every
  // field shown for it. A reply written for another page, or for this page before a tag edit, a replaced target or a
  // changed row, names ids this request does not have instead of landing on different skills.
  return { entries: batches[page], omitted, audited, total: sorted.length, pages };
}

// Offline duplicate and drift groups over the whole library from fingerprints alone: the same fingerprint is a
// duplicate, the same name with different fingerprints is drift. A skill with no fingerprint is left out.
export function localAudit(all: AuditEntry[]): OrganizerRequest["audit"] {
  const entries = all.filter((entry) => entry.fingerprint !== "");
  const group = (by: (entry: AuditEntry) => string) => {
    const groups = new Map<string, AuditEntry[]>();
    for (const entry of entries) {
      const key = by(entry);
      const group = groups.get(key);
      if (group) group.push(entry);
      else groups.set(key, [entry]);
    }
    return groups;
  };
  const duplicates = [...group((entry) => entry.fingerprint)].filter(([, items]) => items.length > 1)
    .map(([, items]) => ({ keys: items.map((item) => item.key), why: `Identical files under ${[...new Set(items.map((item) => item.name))].join(", ")}` }));
  const drift = [...group((entry) => entry.name)].filter(([, items]) => new Set(items.map((item) => item.fingerprint)).size > 1)
    .map(([name, items]) => ({ keys: items.map((item) => item.key), why: `${name} has ${new Set(items.map((item) => item.fingerprint)).size} different versions` }));
  return { duplicates, drift };
}

function renderBatch(entries: OrganizerEntry[], page: number, copies: PromptCopies) {
  const snapshot = createHash("sha256").update(JSON.stringify(entries.map(({ key, directory, revision, name, tags, line }) => [key, directory, revision, name, tags, line]))).digest("hex");
  const lines = entries.map((entry, index) => ({ ...entry.line, id: `b${page + 1}-${snapshot.slice(0, ID_SCOPE)}s${index + 1}` }));
  const rendered = renderPrompt("organize", { skills: lines.map((line) => JSON.stringify(line)).join("\n") }, copies);
  const text = lines.length === 0 ? "" : visible(rendered.text);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > ORGANIZER_LIMITS.bytes) throw new PackdeckError("the request is larger than the Organizer byte limit", "REFUSED");
  assertNoCredential(text, "the request");
  return {
    prompt: { id: "organize" as const, version: rendered.version, text },
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes,
    skills: entries.length,
    snapshot,
    keys: entries.map((entry) => entry.key),
    ids: Object.fromEntries(entries.map((entry, index) => [lines[index].id, entry.key])),
  };
}

export async function organizerRequest(home: string, skills: OrganizerSkill[], page = 0, incompleteRoots: string[] = [], pause = inventoryPause(), copies: PromptCopies = {}): Promise<OrganizerRequest> {
  const { entries, omitted, audited, total, pages } = await organizerLines(home, skills, page, pause, copies);
  return {
    kind: "organize", ...renderBatch(entries, page, copies), omitted, total, page, pages, incompleteRoots,
    unaudited: audited.filter((entry) => entry.fingerprint === "").length,
    audit: localAudit(audited),
  };
}

export async function recheckOrganizerBatch(home: string, skills: OrganizerSkill[], page: number, signal?: AbortSignal, copies: PromptCopies = {}) {
  const pause = inventoryPause(signal);
  const entries: OrganizerEntry[] = [];
  const inventories: Array<NonNullable<Awaited<ReturnType<typeof inventory>>>> = [];
  for (const skill of skills) {
    await pause();
    const checked = await inventory(skill.directory, skill.boundary, pause, signal);
    const entry = taggingEntry(home, skill, checked);
    if (!entry || !checked) return null;
    entries.push(entry);
    inventories.push(checked);
  }
  if (entries.reduce((total, entry) => total + entry.entries, 0) > BATCH_ENTRIES) return null;
  const currentYielding = async () => {
    for (const checked of inventories) if (!await checked.checkAfterYielding()) return false;
    return true;
  };
  if (!await currentYielding()) return null;
  const current = () => {
    try { return inventories.every((checked) => checked.checkNow()); }
    catch { return false; }
  };
  return { ...renderBatch(entries, page, copies), currentYielding, current };
}

export interface OrganizerReply {
  tags: Array<{ key: string; add: string[] }>;
  duplicates: AuditGroup[];
  drift: AuditGroup[];
}

type RouteUse = { route: string; at: number };

function repliesFolder(home: string) { return path.join(home, "organizer-replies"); }
function replyFile(home: string, batch: string) {
  return path.join(repliesFolder(home), `${createHash("sha256").update(batch).digest("hex")}.json`);
}
function routeHistoryFile(home: string) { return path.join(home, "organizer-routes.json"); }

function readOrganizerRecord(file: string, home: string, limit: number): string | null {
  try { fs.lstatSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const seen = routeLeaf(file, home);
  if (!seen?.isFile() || seen.nlink !== 1n || seen.size > BigInt(limit)) throw new PackdeckError("the retained Organizer record is not a bounded plain file", "REFUSED");
  return readPlain(file, home, seen, (fd) => {
    const bytes = Buffer.alloc(Math.min(Number(seen.size) + 1, limit + 1));
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, null);
      if (!read) break;
      count += read;
    }
    if (count !== Number(seen.size)) throw new PackdeckError("the retained Organizer record changed while it was read", "CONFLICT");
    return bytes.toString("utf8", 0, count);
  });
}

export function retainedOrganizerReply(home: string, batch: string, ids: OrganizerRequest["ids"]): OrganizerReply | null {
  const saved = readOrganizerRecord(replyFile(home, batch), home, REVIEW_REPLY_LIMITS.replyBytes);
  return saved === null ? null : parseOrganizerReply(saved, ids);
}

const ORGANIZER_ROUTES = ["claude-code", "codex", "grok"];
export function organizerRouteUses(home: string): RouteUse[] {
  const saved = readOrganizerRecord(routeHistoryFile(home), home, 256);
  if (saved === null) return [];
  const routes = JSON.parse(saved) as Record<string, number>;
  return ORGANIZER_ROUTES.flatMap((route) => Number.isSafeInteger(routes?.[route]) ? [{ route, at: routes[route] }] : []);
}

export async function keepOrganizerReply(home: string, batch: string, ids: OrganizerRequest["ids"], reply: OrganizerReply, used: RouteUse | undefined, beforePublish: () => void, settle?: () => Promise<void>): Promise<string | undefined> {
  const folder = repliesFolder(home);
  fs.mkdirSync(folder, { recursive: true });
  const seen = routeLeaf(folder, home);
  if (!seen?.isDirectory()) throw new PackdeckError("the retained Organizer replies are not in a plain folder", "REFUSED");
  const byKey = new Map(Object.entries(ids).map(([id, key]) => [key, id]));
  const groups = (items: AuditGroup[]) => items.map(({ keys, why }) => ({ ids: keys.map((key) => byKey.get(key)), why }));
  const saved = JSON.stringify({ tags: reply.tags.map(({ key, add }) => ({ id: byKey.get(key), add })), duplicates: groups(reply.duplicates), drift: groups(reply.drift) });
  await atomicWriteYielding(replyFile(home, batch), saved, () => {
    const now = routeLeaf(folder, home);
    // Staging changes the folder's times, so compare its identity, not its timestamps.
    if (!now?.isDirectory() || seen.dev !== now.dev || seen.ino !== now.ino) throw new PackdeckError("the Organizer reply folder changed before the reply was saved", "CONFLICT");
    beforePublish();
  }, settle);
  if (!used || !ORGANIZER_ROUTES.includes(used.route)) return;
  try {
    const routes = Object.fromEntries(organizerRouteUses(home).map(({ route, at }) => [route, at]));
    routes[used.route] = Math.max(used.at, routes[used.route] ?? 0);
    atomicWrite(routeHistoryFile(home), JSON.stringify(routes));
  } catch {
    return "The reply was kept, but Packdeck could not record its route preference.";
  }
}

function fail(message: string): never {
  throw new PackdeckError(`invalid reply: ${message}`, "INVALID_USAGE");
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
