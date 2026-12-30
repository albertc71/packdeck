import fs from "node:fs";

export const MAX_SCAN_FILE_BYTES = 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function safeReadText(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SCAN_FILE_BYTES) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

// Strips // and /* */ comments and trailing commas outside string literals so JSONC configs
// (such as OpenCode's opencode.jsonc) can be parsed without external dependencies.
function stripJsonc(text: string): { json: string; hasComments: boolean } {
  let out = "";
  let inString = false;
  let escape = false;
  let hasComments = false;
  const nextSignificant = (from: number): string => {
    let j = from;
    while (j < text.length) {
      const c = text[j];
      const n = text[j + 1];
      if (/\s/.test(c)) {
        j += 1;
        continue;
      }
      if (c === "/" && n === "/") {
        j += 2;
        while (j < text.length && text[j] !== "\n") j += 1;
        continue;
      }
      if (c === "/" && n === "*") {
        j += 2;
        while (j < text.length - 1 && !(text[j] === "*" && text[j + 1] === "/")) j += 1;
        j += 2;
        continue;
      }
      return c;
    }
    return "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      hasComments = true;
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      if (i < text.length && text[i] === "\n") out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      hasComments = true;
      i += 2;
      while (i < text.length - 1 && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === ",") {
      const sig = nextSignificant(i + 1);
      if (sig === "}" || sig === "]") continue;
    }
    out += ch;
  }
  return { json: out, hasComments };
}

export function parseJsonOrJsonc(text: string): { value: unknown; hasComments: boolean } | null {
  try {
    return { value: JSON.parse(text), hasComments: false };
  } catch {
    const stripped = stripJsonc(text);
    try {
      return { value: JSON.parse(stripped.json), hasComments: stripped.hasComments };
    } catch {
      return null;
    }
  }
}
