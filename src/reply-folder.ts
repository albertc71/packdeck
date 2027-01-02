import fs from "node:fs";
import path from "node:path";
import { frontMatterText } from "./front-matter.ts";
import { MANIFESTS } from "./plugin-parts.ts";
import { FILES_REPLY_LIMITS, type FilesReply } from "./replies.ts";
import { PackdeckError } from "./store.ts";

// Folders walked before a folder of files is refused as too deep or wide to be a build.
const FOLDER_LIMIT = 400;

function fail(message: string, code: "INVALID_USAGE" | "NOT_FOUND" | "REFUSED" | "CONFLICT" | "RUNTIME_ERROR" = "INVALID_USAGE"): never {
  throw new PackdeckError(`invalid folder: ${message}`, code);
}

// Reads a folder an agent wrote as a build reply: every plain file under it, by its path relative to the folder.
// Nothing is read through a link: the folder itself, a link or junction inside it, or any other kind of entry is
// refused. Sizes are measured before reading, so a huge file is refused without reading it. A refusal names a
// file as files[N], its place among the folder's files sorted by path, the same label validate gives a reply.
export function readReplyFolder(folder: string, kind: "skill" | "plugin"): FilesReply {
  const files = readFolderFiles(folder);
  return kind === "skill" ? skillReply(files) : pluginReply(files);
}

// The same files without a whole build's layout, as a fix reply returns only the files it was shown.
export function readFolderFiles(folder: string): FilesReply["files"] {
  let root: fs.Stats;
  try {
    root = fs.lstatSync(folder);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    fail(
      `this computer cannot open the folder${typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}`,
      code === "ENOENT" ? "NOT_FOUND" : "RUNTIME_ERROR",
    );
  }
  if (root.isSymbolicLink()) fail("the folder is a link; give the folder itself", "REFUSED");
  if (!root.isDirectory()) fail("not a folder");
  const found: { relative: string; size: number; ino: bigint; dev: bigint }[] = [];
  let folders = 0;
  let others = 0;
  const visit = (directory: string, prefix: string) => {
    if (++folders > FOLDER_LIMIT) fail(`more than ${FOLDER_LIMIT} folders`);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(full, relative);
        continue;
      }
      if (!entry.isFile()) {
        others++;
        continue;
      }
      const stat = fs.lstatSync(full, { bigint: true });
      found.push({ relative, size: Number(stat.size), ino: stat.ino, dev: stat.dev });
      if (found.length > FILES_REPLY_LIMITS.files) fail(`more than ${FILES_REPLY_LIMITS.files} files`);
    }
  };
  visit(folder, "");
  if (others > 0) fail("it holds a link or another entry that is not a plain file or folder; write plain files only", "REFUSED");
  if (found.length === 0) fail("it holds no files");
  found.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
  let total = 0;
  const files = found.map((item, index) => {
    if (item.size > FILES_REPLY_LIMITS.fileBytes) fail(`files[${index}] is over ${FILES_REPLY_LIMITS.fileBytes} bytes`);
    total += item.size;
    if (total > FILES_REPLY_LIMITS.totalBytes) fail(`files are over ${FILES_REPLY_LIMITS.totalBytes} bytes in total`);
    const full = path.join(folder, ...item.relative.split("/"));
    const bytes = readSame(full, item, index);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      fail(`files[${index}] is not UTF-8 text`);
    }
    return { path: item.relative, text };
  });
  return files;
}

// Opening follows a link, so the opened file must be the very file the walk measured, by its file id and size: a
// file swapped for a link after the walk is refused, never read through. At most one byte past the measured size
// is read.
function readSame(full: string, item: { size: number; ino: bigint; dev: bigint }, index: number): Buffer {
  const changed = (): never => fail(`files[${index}] changed while it was read`, "CONFLICT");
  let handle: number;
  try { handle = fs.openSync(full, "r"); } catch { return changed(); }
  try {
    const stat = fs.fstatSync(handle, { bigint: true });
    if (!stat.isFile() || stat.ino !== item.ino || stat.dev !== item.dev || Number(stat.size) !== item.size) changed();
    const buffer = Buffer.alloc(item.size + 1);
    let length = 0;
    for (let read = -1; read !== 0 && length < buffer.length; length += read) read = fs.readSync(handle, buffer, length, buffer.length - length, null);
    if (length !== item.size) changed();
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(handle);
  }
}

function skillReply(files: FilesReply["files"]): FilesReply {
  const tops = [...new Set(files.map((file) => file.path.split("/")[0]))];
  if (tops.length !== 1 || !files.every((file) => file.path.includes("/"))) fail("a skill folder holds one folder, named for the skill, and nothing beside it");
  const name = tops[0];
  const skill = files.find((file) => file.path === `${name}/SKILL.md`);
  if (!skill) fail("the skill's folder needs a SKILL.md");
  const description = frontMatterText(skill.text, "description");
  if (description === null) fail("the skill's SKILL.md needs a description in its front matter");
  return { name, description, files };
}

function pluginReply(files: FilesReply["files"]): FilesReply {
  const manifest = MANIFESTS.map((name) => files.find((file) => file.path === name)).find(Boolean);
  if (!manifest) fail("a plugin needs .claude-plugin/plugin.json");
  let value: unknown;
  try {
    value = JSON.parse(manifest.text.replace(/^﻿/, ""));
  } catch {
    fail("the plugin manifest is not JSON");
  }
  const record = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  if (typeof record.name !== "string" || typeof record.description !== "string") fail("the plugin manifest needs a name and a description as text");
  return { name: record.name, description: record.description, files };
}
