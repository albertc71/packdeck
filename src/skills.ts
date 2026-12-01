import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SkillRecord } from "./types.ts";

const SKIP = new Set([".git", "node_modules"]);

export function discoverSkills(root: string, packId: string, author: string, followLinks = false): SkillRecord[] {
  const skills: SkillRecord[] = [];
  if (!fs.existsSync(root)) return skills;
  for (const file of walk(root, followLinks)) {
    if (path.basename(file) !== "SKILL.md") continue;
    const directory = path.dirname(file);
    const text = fs.readFileSync(file, "utf8");
    const name = frontmatter(text, "name") ?? path.basename(directory);
    const skillAuthor = frontmatter(text, "author") ?? author;
    skills.push({ packId, name, author: skillAuthor, directory });
  }
  skills.sort((left, right) => left.name.localeCompare(right.name) || left.directory.localeCompare(right.directory));
  return skills;
}

export function packAuthor(root: string, fallback: string): { author: string; pluginNames: string[] } {
  const names: string[] = [];
  let author = fallback;
  for (const file of walk(root)) {
    if (path.basename(file) !== "plugin.json") continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { name?: string; author?: { name?: string } };
      if (parsed.name) names.push(parsed.name);
      if (parsed.author?.name && author === fallback) author = parsed.author.name;
    } catch {
      continue;
    }
  }
  return { author, pluginNames: [...new Set(names)] };
}

export function listSkillFiles(directory: string): string[] {
  return walk(directory).map((file) => path.relative(directory, file).replaceAll("\\", "/")).sort();
}

export function readSkillFile(directory: string, relative: string): string {
  const target = path.resolve(directory, relative);
  const root = path.resolve(directory);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error("that file is outside the skill");
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`no file ${relative}`);
  const bytes = fs.readFileSync(target);
  if (bytes.includes(0)) throw new Error(`${relative} is not text`);
  return bytes.toString("utf8");
}

export function fingerprint(roots: string[]): { hash: string; files: number } {
  const lines: string[] = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const file of walk(root, true)) {
      const hash = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
      lines.push(`${hash}  ${path.relative(root, file).replaceAll("\\", "/")}`);
    }
  }
  lines.sort();
  return {
    hash: createHash("sha256").update(lines.join("\n")).digest("hex"),
    files: lines.length,
  };
}

export function frontmatter(text: string, key: string): string | null {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return null;
  const end = text.indexOf("\n---", 3);
  if (end < 0) return null;
  const block = text.slice(0, end);
  const match = block.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim().replace(/^["']|["']$/g, "") : null;
}

function walk(root: string, followLinks = false): string[] {
  const files: string[] = [];
  const visited = new Set<string>();
  const visit = (directory: string) => {
    let real = directory;
    try {
      real = fs.realpathSync(directory);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP.has(entry.name)) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.push(full);
      else if (followLinks && entry.isSymbolicLink()) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        if (stat.isDirectory()) visit(full);
        else if (stat.isFile()) files.push(full);
      }
    }
  };
  visit(root);
  return files;
}
