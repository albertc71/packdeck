/**
 * Edits one TOML table, assignment or string array and leaves every other line in place.
 * Codex and Grok keep comments in these files; a rewrite would drop them.
 */

export function upsertTable(text: string, header: string, assignments: Record<string, string> | null): string {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const block = findTable(normalized, header);
  if (assignments === null) {
    if (!block) return normalized;
    const start = block.start === 0 ? 0 : block.start - (normalized[block.start - 1] === "\n" ? 1 : 0);
    return normalized.slice(0, start) + normalized.slice(block.end);
  }
  if (!block) {
    const prefix = normalized === "" || normalized.endsWith("\n\n") || normalized === "\n" ? "" : "\n";
    const lines = [header, ...Object.entries(assignments).map(([key, value]) => `${key} = ${value}`), ""];
    return normalized + prefix + lines.join("\n");
  }
  let body = normalized.slice(block.headerEnd, block.end);
  for (const [key, value] of Object.entries(assignments)) {
    const line = new RegExp(`(^|\\n)([ \\t]*)${key}[ \\t]*=.*(?:\\n|$)`);
    if (line.test(body)) {
      body = body.replace(line, `$1$2${key} = ${value}\n`);
    } else {
      body = `${key} = ${value}\n` + body;
    }
  }
  return normalized.slice(0, block.headerEnd) + body + normalized.slice(block.end);
}

export function removeAssignment(text: string, header: string, key: string): string {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const block = findTable(normalized, header);
  if (!block) return normalized;
  const body = normalized.slice(block.headerEnd, block.end);
  const assignment = findAssignment(body, key);
  if (!assignment) return normalized;
  let end = assignment.end;
  if (body[end] === "\n") end += 1;
  return normalized.slice(0, block.headerEnd) + body.slice(0, assignment.start) + body.slice(end) + normalized.slice(block.end);
}

export function assignmentValue(text: string, header: string, key: string): string {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const block = findTable(normalized, header);
  if (!block) return "absent";
  const assignment = findAssignment(normalized.slice(block.headerEnd, block.end), key);
  return assignment ? assignment.raw.trim() : "absent";
}

export function tableIsEmpty(text: string, header: string): boolean {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const block = findTable(normalized, header);
  if (!block) return true;
  return !normalized
    .slice(block.headerEnd, block.end)
    .split("\n")
    .some((line) => line.trim() !== "" && !line.trim().startsWith("#"));
}

export function editTomlStringArray(text: string, section: string, key: string, add: string[], remove: string[]): string {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const header = `[${section}]`;
  let block = findTable(normalized, header);
  let working = normalized;
  if (!block) {
    working = normalized + (normalized.endsWith("\n\n") || normalized === "" ? "" : "\n") + `${header}\n`;
    block = findTable(working, header);
  }
  if (!block) throw new Error(`missing [${section}]`);
  const body = working.slice(block.headerEnd, block.end);
  const assignment = findAssignment(body, key);
  const removeSet = new Set(remove);
  if (!assignment) {
    if (add.length === 0) return working;
    const inserted = `${key} = ${formatArray(add)}\n`;
    return working.slice(0, block.headerEnd) + inserted + working.slice(block.headerEnd);
  }
  const current = parseStringArray(assignment.raw);
  const next = current.filter((item) => !removeSet.has(item));
  for (const item of add) {
    if (!next.includes(item)) next.push(item);
  }
  const rendered = `${assignment.indent}${key} = ${formatArray(next)}`;
  return working.slice(0, block.headerEnd + assignment.start) + rendered + working.slice(block.headerEnd + assignment.end);
}

export function upsertSkillsConfig(text: string, skillPath: string, enabled: boolean | null): string {
  const normalized = text.endsWith("\n") || text === "" ? text : text + "\n";
  const blocks = skillBlocks(normalized);
  const match = blocks.find((block) => pathsEqual(block.path, skillPath));
  if (enabled === null) {
    if (!match) return normalized;
    const start = match.start > 0 && normalized[match.start - 1] === "\n" ? match.start - 1 : match.start;
    return normalized.slice(0, start) + normalized.slice(match.end);
  }
  if (!match) {
    const literal = quoteToml(skillPath);
    return normalized + `\n[[skills.config]]\npath = ${literal}\nenabled = ${enabled}\n`;
  }
  if (/^[ \t]*enabled[ \t]*=.*$/m.test(normalized.slice(match.start, match.end))) {
    const body = normalized.slice(match.start, match.end).replace(
      /^([ \t]*)enabled[ \t]*=.*$/m,
      `$1enabled = ${enabled}`,
    );
    return normalized.slice(0, match.start) + body + normalized.slice(match.end);
  }
  return normalized.slice(0, match.end) + `enabled = ${enabled}\n` + normalized.slice(match.end);
}

function findTable(text: string, header: string): { start: number; headerEnd: number; end: number } | null {
  const lines = text.split("\n");
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() === header) {
      const start = offset;
      const headerEnd = offset + line.length + 1;
      let end = headerEnd;
      for (let next = index + 1; next < lines.length; next += 1) {
        if (/^\s*\[/.test(lines[next])) break;
        end += lines[next].length + 1;
      }
      return { start, headerEnd, end };
    }
    offset += line.length + 1;
  }
  return null;
}

function findAssignment(body: string, key: string): { start: number; end: number; indent: string; raw: string } | null {
  const pattern = new RegExp(`(^|\\n)([ \\t]*)${key}[ \\t]*=[ \\t]*`);
  const found = pattern.exec(body);
  if (!found) return null;
  const start = found.index + found[1].length;
  const valueStart = start + found[0].length - found[1].length;
  const raw = readTomlValue(body, valueStart);
  return { start, end: valueStart + raw.length, indent: found[2], raw };
}

function readTomlValue(text: string, start: number): string {
  if (text[start] === "[") {
    let depth = 0;
    let inString = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (char === '"' && text[index - 1] !== "\\") inString = !inString;
      if (inString) continue;
      if (char === "[") depth += 1;
      if (char === "]") {
        depth -= 1;
        if (depth === 0) return text.slice(start, index + 1);
      }
    }
    throw new Error("unclosed TOML array");
  }
  const line = text.slice(start).split("\n")[0];
  return line.trimEnd();
}

function parseStringArray(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "[]") return [];
  const matches = trimmed.matchAll(/"((?:\\.|[^"\\])*)"/g);
  return [...matches].map((match) => JSON.parse(`"${match[1]}"`) as string);
}

function formatArray(items: string[]): string {
  if (items.length === 0) return "[]";
  return `[${items.map((item) => JSON.stringify(item)).join(", ")}]`;
}

function skillBlocks(text: string): { start: number; end: number; path: string }[] {
  const lines = text.split("\n");
  const blocks: { start: number; end: number; path: string }[] = [];
  let offset = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === "[[skills.config]]") {
      const start = offset;
      let end = offset + lines[index].length + 1;
      let skillPath = "";
      for (let next = index + 1; next < lines.length; next += 1) {
        if (/^\s*\[/.test(lines[next])) break;
        const pathLine = lines[next].match(/^[ \t]*path[ \t]*=[ \t]*(.+)$/);
        if (pathLine) skillPath = unquote(pathLine[1].trim());
        end += lines[next].length + 1;
      }
      if (skillPath) blocks.push({ start, end, path: skillPath });
    }
    offset += lines[index].length + 1;
  }
  return blocks;
}

function unquote(literal: string): string {
  if (literal.startsWith("'") && literal.endsWith("'")) return literal.slice(1, -1);
  if (literal.startsWith('"') && literal.endsWith('"')) return JSON.parse(literal) as string;
  return literal;
}

function quoteToml(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  return JSON.stringify(value);
}

function pathsEqual(left: string, right: string): boolean {
  return left.replaceAll("\\", "/").toLowerCase() === right.replaceAll("\\", "/").toLowerCase();
}
