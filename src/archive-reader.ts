import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { PackdeckError } from "./store.ts";

export const ARCHIVE_MAX_FILES = 10000;
export const ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_MAX_RATIO = 100;

interface Entry {
  name: string;
  directory: boolean;
  data?: Buffer;
}

const reserved = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

// Returns the entry's path segments, refusing anything that could land outside the target folder
// or mean something special to Windows or macOS file systems.
export function safeSegments(name: string): string[] {
  if (!name || name.includes("\0") || name.includes("\\") || /[\u0000-\u001f\u007f]/.test(name)) throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`);
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`);
  const trimmed = name.replace(/^(\.\/)+/, "").replace(/\/$/, "");
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /[<>:"|?*]/.test(segment) || /[. ]$/.test(segment) || reserved.test(segment)) {
      throw new PackdeckError(`unsafe archive path ${JSON.stringify(name)}`);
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

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

class Budget {
  files = 0;
  bytes = 0;
  readonly archiveSize: number;
  constructor(archiveSize: number) {
    this.archiveSize = archiveSize;
  }
  add(size: number) {
    this.bytes += size;
    if (++this.files > ARCHIVE_MAX_FILES || this.bytes > ARCHIVE_MAX_BYTES) throw new PackdeckError("archive is too large");
    if (this.bytes > Math.max(this.archiveSize, 1) * ARCHIVE_MAX_RATIO) throw new PackdeckError("archive expands more than 100 to 1");
  }
  remaining(): number {
    return Math.min(ARCHIVE_MAX_BYTES, Math.max(this.archiveSize, 1) * ARCHIVE_MAX_RATIO) - this.bytes;
  }
}

function readZip(bytes: Buffer): Entry[] {
  let end = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 65535); offset--) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) { end = offset; break; }
  }
  if (end < 0) throw new PackdeckError("invalid zip archive");
  const count = bytes.readUInt16LE(end + 10);
  const directorySize = bytes.readUInt32LE(end + 12);
  let offset = bytes.readUInt32LE(end + 16);
  if (count === 0xffff || offset === 0xffffffff || directorySize === 0xffffffff) throw new PackdeckError("zip64 archives are not supported");
  if (bytes.readUInt16LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count) throw new PackdeckError("split zip archives are not supported");
  if (offset + directorySize > end) throw new PackdeckError("invalid zip archive");
  const budget = new Budget(bytes.length);
  const entries: Entry[] = [];
  for (let index = 0; index < count; index++) {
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
    if (flags & 0x41) throw new PackdeckError("encrypted zip archives are not supported");
    const name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
    const directory = name.endsWith("/");
    const mode = madeBy === 3 ? external >>> 16 : 0;
    const type = mode & 0o170000;
    if (type === 0o120000) throw new PackdeckError(`archive links are refused: ${name}`);
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw new PackdeckError(`archive devices and special files are refused: ${name}`);
    if (directory || type === 0o040000) {
      entries.push({ name, directory: true });
      continue;
    }
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw new PackdeckError("invalid zip archive");
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + compressedSize > bytes.length) throw new PackdeckError("invalid zip archive");
    const packed = bytes.subarray(start, start + compressedSize);
    if (size > budget.remaining()) throw new PackdeckError(size > ARCHIVE_MAX_BYTES ? "archive is too large" : "archive expands more than 100 to 1");
    let data: Buffer;
    if (method === 0) data = Buffer.from(packed);
    else if (method === 8) {
      try {
        data = zlib.inflateRawSync(packed, { maxOutputLength: Math.max(size, 1) });
      } catch {
        throw new PackdeckError(`invalid zip entry ${name}`);
      }
    } else throw new PackdeckError(`unsupported zip compression in ${name}`);
    if (data.length !== size || crc32(data) !== crc) throw new PackdeckError(`invalid zip entry ${name}`);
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
  if (block[start] & 0x80) throw new PackdeckError("archive entry is too large");
  const text = field(block, start, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new PackdeckError("invalid tar archive");
  return text ? parseInt(text, 8) : 0;
}

function paxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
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

function readTar(compressed: Buffer): Entry[] {
  const budget = new Budget(compressed.length);
  let bytes: Buffer;
  try {
    bytes = zlib.gunzipSync(compressed, { maxOutputLength: budget.remaining() + 1024 * 1024 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) throw new PackdeckError("archive expands more than 100 to 1");
    throw new PackdeckError("invalid gzip archive");
  }
  const entries: Entry[] = [];
  let offset = 0;
  let longName: string | null = null;
  let pax: Record<string, string> = {};
  while (offset + 512 <= bytes.length) {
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
    if (type === "x") { pax = paxRecords(data); continue; }
    if (type === "g") continue;
    if (type === "L") { longName = data.toString("utf8").replace(/\0+$/, ""); continue; }
    const prefix = block.subarray(257, 263).toString("ascii").startsWith("ustar") ? field(block, 345, 155) : "";
    const name = pax.path ?? longName ?? (prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100));
    longName = null;
    pax = {};
    if (type === "1" || type === "2" || type === "K") throw new PackdeckError(`archive links are refused: ${name}`);
    if (type === "5") { entries.push({ name, directory: true }); continue; }
    if (type !== "0" && type !== "7") throw new PackdeckError(`archive devices and special files are refused: ${name}`);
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
export function extractArchive(bytes: Buffer, target: string): void {
  const kind = archiveKind(bytes);
  if (!kind) throw new PackdeckError("download is not a zip or tar.gz archive");
  const entries = kind === "zip" ? readZip(bytes) : readTar(bytes);
  const parsed = entries.map((entry) => ({ ...entry, segments: safeSegments(entry.name) }));
  const tops = new Set(parsed.map((entry) => entry.segments[0]));
  const strip = tops.size === 1 && parsed.every((entry) => entry.segments.length > 1 || entry.directory) ? 1 : 0;
  const seen = new Map<string, boolean>();
  for (const entry of parsed) {
    const segments = entry.segments.slice(strip);
    if (segments.length === 0) continue;
    for (let depth = 1; depth <= segments.length; depth++) {
      const key = segments.slice(0, depth).join("/").normalize("NFC").toLowerCase();
      const isDirectory = depth < segments.length || entry.directory;
      const earlier = seen.get(key);
      if (earlier !== undefined && (!earlier || !isDirectory)) throw new PackdeckError(`archive has duplicate or case-colliding names: ${entry.name}`);
      seen.set(key, isDirectory);
    }
  }
  fs.mkdirSync(target, { recursive: true });
  for (const entry of parsed) {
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
