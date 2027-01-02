import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PackdeckError } from "./store.ts";

export const ARCHIVE_MAX_FILES = 10000;
export const ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_MAX_RATIO = 100;
export const ARCHIVE_MAX_PATH = 1024;
export const SOURCE_LIMIT_MESSAGE = "source is over the 10,000-file or 100 MB limit";

interface Entry {
  name: string;
  directory: boolean;
  data?: Buffer;
}

const reserved = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

// Returns the entry's path segments, refusing anything that could land outside the target folder
// or mean something special to Windows or macOS file systems. Repository metadata (.git, or its
// Windows short name) is refused too: the preview hash skips it, so it would reach a pack unseen.
export function safeSegments(name: string): string[] {
  if (name.length > ARCHIVE_MAX_PATH) throw new PackdeckError(`archive path is longer than ${ARCHIVE_MAX_PATH} characters`, "REFUSED");
  if (!name ||name.includes("\0") || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`, "REFUSED");
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`, "REFUSED");
  const trimmed = name.replace(/^(\.\/)+/, "").replace(/\/$/, "");
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[<>:"|?*]/.test(segment) || /[. ]$/.test(segment) || reserved.test(segment) || /^\.git$|^git~\d+$/i.test(segment)) {
      throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`, "REFUSED");
    }
  }
  return segments;
}

function crcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
}
const table = crcTable();

// previous continues a checksum over data that follows bytes already summed.
function crc32(data: Buffer, previous = 0): number {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (const byte of data) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// The entry and byte totals one staged source may write, shared by every archive and file it
// reads; folder records count as entries too. deadline is the time, in Date.now() milliseconds,
// by which the whole staging must finish, and signal is the stage's cancel or deadline signal.
// cancelFile is the marker a cancel from another process writes: the stage's file watcher cannot
// see it while work runs without yielding, so that work looks for the file itself.
// Work that runs without yielding to the timer checks all three between files and between chunks.
export interface SourceTotals {
  files: number;
  bytes: number;
  deadline?: number;
  signal?: AbortSignal;
  cancelFile?: string;
  cancelCheckedAt?: number;
}

// Looking for the cancel marker is a file-system call, so it happens at most every 50 ms.
const CANCEL_CHECK_MS = 50;

export function inTime(totals: SourceTotals): void {
  if (totals.signal?.aborted) throw totals.signal.reason instanceof PackdeckError ? totals.signal.reason : new PackdeckError("import cancelled");
  const now = Date.now();
  if (totals.deadline !== undefined && now > totals.deadline) throw new PackdeckError("import took too long");
  if (totals.cancelFile !== undefined && now - (totals.cancelCheckedAt ?? 0) >= CANCEL_CHECK_MS) {
    totals.cancelCheckedAt = now;
    if (fs.existsSync(totals.cancelFile)) throw new PackdeckError("import cancelled");
  }
}

const CHUNK_BYTES = 64 * 1024;

// Decompresses chunk by chunk, checking the deadline between chunks and yielding to the stage's
// timers, so one large entry cannot hold the stage past its limits. Returns null once the
// output passes limit; a bad stream throws a zlib error the caller names.
async function inflate(input: Buffer, gzip: boolean, limit: number, totals: SourceTotals): Promise<{ data: Buffer; crc: number } | null> {
  const stream = gzip ? zlib.createGunzip({ chunkSize: CHUNK_BYTES }) : zlib.createInflateRaw({ chunkSize: CHUNK_BYTES });
  stream.end(input);
  const chunks: Buffer[] = [];
  let length = 0;
  let crc = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    inTime(totals);
    length += chunk.length;
    if (length > limit) return null;
    if (!gzip) crc = crc32(chunk, crc);
    chunks.push(chunk);
  }
  return { data: Buffer.concat(chunks, length), crc };
}

async function storedChecksum(data: Buffer, totals: SourceTotals): Promise<number> {
  let crc = 0;
  for (let start = 0; start < data.length; start += CHUNK_BYTES) {
    inTime(totals);
    crc = crc32(data.subarray(start, start + CHUNK_BYTES), crc);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return crc;
}

export function countFile(totals: SourceTotals, size: number): void {
  inTime(totals);
  totals.bytes += size;
  if (++totals.files > ARCHIVE_MAX_FILES || totals.bytes > ARCHIVE_MAX_BYTES) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
}

class Budget {
  bytes = 0;
  readonly archiveSize: number;
  readonly totals: SourceTotals;
  constructor(archiveSize: number, totals: SourceTotals) {
    this.archiveSize = archiveSize;
    this.totals = totals;
  }
  add(size: number) {
    this.bytes += size;
    countFile(this.totals, size);
    if (this.bytes > Math.max(this.archiveSize, 1) * ARCHIVE_MAX_RATIO) throw new PackdeckError("archive expands more than 100 to 1", "REFUSED");
  }
  remaining(): number {
    return Math.min(ARCHIVE_MAX_BYTES - this.totals.bytes, Math.max(this.archiveSize, 1) * ARCHIVE_MAX_RATIO - this.bytes);
  }
}

async function readZip(bytes: Buffer, totals: SourceTotals): Promise<Entry[]> {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 65535); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) throw new PackdeckError("invalid zip archive");
  const count = bytes.readUInt16LE(end + 10);
  const directorySize = bytes.readUInt32LE(end + 12);
  let offset = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff || directorySize === 0xffffffff) throw new PackdeckError("zip64 archives are not supported", "REFUSED");
  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count) throw new PackdeckError("split zip archives are not supported", "REFUSED");
  if (offset + directorySize > end) throw new PackdeckError("invalid zip archive");
  if (totals.files + count > ARCHIVE_MAX_FILES) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
  const budget = new Budget(bytes.length, totals);
  const entries: Entry[] = [];
  for (let index = 0; index < count; index++) {
    inTime(totals);
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw new PackdeckError("invalid zip archive");
    const madeBy = bytes.readUInt16LE(offset + 4) >> 8;
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const crc = bytes.readUInt32LE(offset + 16);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const size = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const external = bytes.readUInt32LE(offset + 38);
    const local = bytes.readUInt32LE(offset + 42);
    const rawName = bytes.subarray(offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x41) throw new PackdeckError("encrypted zip archives are not supported", "REFUSED");
    const name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
    const directory = name.endsWith("/");
    const mode = madeBy === 3 ? external >>> 16 : 0;
    const type = mode & 0o170000;
    if (type === 0o120000) throw new PackdeckError(`archive links are refused: ${name}`, "REFUSED");
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw new PackdeckError(`archive devices and special files are refused: ${name}`, "REFUSED");
    if (directory || type === 0o040000) {
      entries.push({ name, directory: true });
      continue;
    }
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw new PackdeckError("invalid zip archive");
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + compressedSize > bytes.length) throw new PackdeckError("invalid zip archive");
    const packed = bytes.subarray(start, start + compressedSize);
    if (size > budget.remaining()) throw new PackdeckError(size > ARCHIVE_MAX_BYTES - totals.bytes ? SOURCE_LIMIT_MESSAGE : "archive expands more than 100 to 1", "REFUSED");
    let data: Buffer;
    let sum: number;
    if (method === 0) {
      data = Buffer.from(packed);
      sum = await storedChecksum(data, totals);
    } else if (method === 8) {
      let inflated: Awaited<ReturnType<typeof inflate>>;
      try {
        inflated = await inflate(packed, false, size, totals);
      } catch (error) {
        if (error instanceof PackdeckError) throw error;
        throw new PackdeckError(`invalid zip entry ${name}`);
      }
      if (!inflated) throw new PackdeckError(`invalid zip entry ${name}`);
      ({ data, crc: sum } = inflated);
    } else throw new PackdeckError(`unsupported zip compression in ${name}`, "REFUSED");
    if (data.length !== size || sum !== crc) throw new PackdeckError(`invalid zip entry ${name}`);
    budget.add(data.length);
    entries.push({ name, directory: false, data });
  }
  return entries;
}

function field(block: Buffer, start: number, length: number): string {
  const slice = block.subarray(start, start + length);
  const stop = slice.indexOf(0);
  return slice.subarray(0, stop < 0 ? slice.length : stop).toString("utf8");
}

function octal(block: Buffer, start: number, length: number): number {
  if (block[start] & 0x80) throw new PackdeckError("archive entry is too large", "REFUSED");
  const text = field(block, start, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new PackdeckError("invalid tar archive");
  return text ? parseInt(text, 8) : 0;
}

function paxRecords(data: Buffer, totals: SourceTotals): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    inTime(totals);
    const space = data.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number(data.subarray(offset, space).toString("ascii"));
    if (!Number.isInteger(length) || length <= 0 || offset + length > data.length) throw new PackdeckError("invalid tar archive");
    const record = data.subarray(space + 1, offset + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals > 0) records[record.slice(0, equals)] = record.slice(equals + 1);
    offset += length;
  }
  return records;
}

// A pax or long-name header only describes the entry after it, so each is held to a size no real
// path and its attributes need, and an entry may have at most one of each.
const TAR_EXTENSION_MAX_BYTES = 64 * 1024;

async function readTar(compressed: Buffer, totals: SourceTotals): Promise<Entry[]> {
  const budget = new Budget(compressed.length, totals);
  let inflated: Awaited<ReturnType<typeof inflate>>;
  try {
    inflated = await inflate(compressed, true, budget.remaining() + 1024 * 1024, totals);
  } catch (error) {
    if (error instanceof PackdeckError) throw error;
    throw new PackdeckError("invalid gzip archive");
  }
  if (!inflated) throw new PackdeckError("archive expands more than 100 to 1", "REFUSED");
  const bytes = inflated.data;
  const entries: Entry[] = [];
  let offset = 0;
  let longName: string | null = null;
  let pax: Record<string, string> | null = null;
  // Folder records are counted once, with every other folder, when names are checked; each one
  // names a folder of its own, so more of them than the limit leaves room for is refused here.
  let folders = 0;
  while (offset + 512 <= bytes.length) {
    inTime(totals);
    const block = bytes.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 0x20 : block[index];
    if (sum !== octal(block, 148, 8)) throw new PackdeckError("invalid tar archive");
    const size = octal(block, 124, 12);
    const type = String.fromCharCode(block[156] || 0x30);
    const dataStart = offset + 512;
    if (dataStart + size > bytes.length) throw new PackdeckError("invalid tar archive");
    const data = bytes.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === "x" || type === "L") {
      if (size > TAR_EXTENSION_MAX_BYTES || (type === "x" ? pax !== null : longName !== null)) throw new PackdeckError("archive has an oversized or repeated tar extension header", "REFUSED");
      if (type === "x") pax = paxRecords(data, totals);
      else longName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "g") continue;
    const prefix = block.subarray(257, 263).toString("ascii").startsWith("ustar") ? field(block, 345, 155) : "";
    const name = pax?.path ?? longName ?? (prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100));
    longName = null;
    pax = null;
    if (type === "1" || type === "2" || type === "K") throw new PackdeckError(`archive links are refused: ${name}`, "REFUSED");
    if (type === "5") {
      if (totals.files + ++folders > ARCHIVE_MAX_FILES) throw new PackdeckError(SOURCE_LIMIT_MESSAGE, "REFUSED");
      entries.push({ name, directory: true });
      continue;
    }
    if (type !== "0" && type !== "7") throw new PackdeckError(`archive devices and special files are refused: ${name}`, "REFUSED");
    budget.add(size);
    entries.push({ name, directory: false, data: Buffer.from(data) });
  }
  return entries;
}

export type ArchiveKind = "zip" | "tar.gz";

export function archiveKind(bytes: Buffer): ArchiveKind | null {
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50) return "zip";
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x06054b50) return "zip";
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return "tar.gz";
  return null;
}

// Writes the archive's files under target. When every entry sits in one top folder, as in the
// archives GitHub, GitLab and most release tools produce, that folder is dropped.
export async function extractArchive(bytes: Buffer, target: string, totals: SourceTotals = { files: 0, bytes: 0 }): Promise<void> {
  const kind = archiveKind(bytes);
  if (!kind) throw new PackdeckError("download is not a zip or tar.gz archive");
  const entries = kind === "zip" ? await readZip(bytes, totals) : await readTar(bytes, totals);
  const parsed = entries.map((entry) => {
    inTime(totals);
    return { ...entry, segments: safeSegments(entry.name) };
  });
  const tops = new Set(parsed.map((entry) => entry.segments[0]));
  const strip = tops.size === 1 && parsed.every((entry) => entry.segments.length > 1 || entry.directory) ? 1 : 0;
  // Names that differ only by case or Unicode normalization land on one file on Windows and macOS,
  // so each folded name may have one spelling, one kind, and at most one explicit entry. The check
  // runs on whole names, before any top folder is dropped, so the top folder is checked too. It
  // walks a tree of folded segments, so its work grows with the names' length, not its square.
  // Files were counted when read; every folder counts once toward the entry limit when it is first
  // seen, as a parent or by its own record, so the count is the same in any record order.
  interface Seen { spelling: string; directory: boolean; explicit: boolean; children: Map<string, Seen> }
  const seen = new Map<string, Seen>();
  for (const { segments, ...entry } of parsed) {
    inTime(totals);
    let level = seen;
    for (let depth = 0; depth < segments.length; depth++) {
      const spelling = segments[depth];
      const key = spelling.normalize("NFC").toLowerCase();
      const explicit = depth === segments.length - 1;
      const directory = !explicit || entry.directory;
      const earlier = level.get(key);
      if (earlier && (earlier.spelling !== spelling || earlier.directory !== directory || !directory || (explicit && earlier.explicit))) {
        throw new PackdeckError(`archive has duplicate or case-colliding names: ${entry.name}`, "REFUSED");
      }
      if (!earlier && directory) countFile(totals, 0);
      const node = earlier ?? { spelling, directory, explicit, children: new Map() };
      node.explicit ||= explicit;
      level.set(key, node);
      level = node.children;
    }
  }
  fs.mkdirSync(target, { recursive: true });
  for (const entry of parsed) {
    inTime(totals);
    const segments = entry.segments.slice(strip);
    if (segments.length === 0) continue;
    const file = path.join(target, ...segments);
    if (entry.directory) fs.mkdirSync(file, { recursive: true });
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, entry.data!, { flag: "wx" });
    }
  }
}
