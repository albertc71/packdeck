import { frontMatterText, readFrontMatter } from "./front-matter.ts";

// Notes on what one agent reads and another may not, in a SKILL.md, subagent or command file. They name a line, a key
// and a tool from the closed lists below, never a value, so nothing a file holds is repeated.

export interface YamlNote {
  line: number;
  // Null for a line that is no key at all.
  field: string | null;
  problem: string;
}

export interface ToolNote {
  line: number;
  ownerLabel: string;
  tools: string[];
  lackedBy: string[];
}

const KEY_LINE = /^(?:"[^"\\]+"|'[^']+'|[A-Za-z0-9_-]+)\s*:(?:\s+(.*?))?\s*$/;
// A key YAML allows and readFrontMatter does not read, such as one holding a dot or a space.
const OTHER_KEY = /^[^\s#"'[\]{}&*!|>%@`,?:-][^#]*?\s*:(?:\s|$)/;
const YES_NO_WORD = /^(?:y|n|yes|no|on|off)$/i;

// Whether text is one whole flow list or map: every bracket and quote closed, nothing but a comment after it, no empty
// entry, and no entry starting with a character YAML keeps for itself.
function wholeFlow(text: string): boolean {
  const open: string[] = [];
  let atStart = true;
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (/\s/.test(char)) continue;
    if (char === "#" && /\s/.test(text[at - 1] ?? " ")) {
      const end = text.indexOf("\n", at);
      if (end < 0) break;
      at = end;
      continue;
    }
    if (at > 0 && open.length === 0) return false;
    if (char === "[" || char === "{") {
      open.push(char === "[" ? "]" : "}");
      atStart = true;
    } else if (char === "]" || char === "}") {
      if (open.pop() !== char) return false;
      atStart = false;
    } else if (char === ",") {
      if (atStart) return false;
      atStart = true;
    } else if (atStart && (char === '"' || char === "'")) {
      for (at++; at < text.length && text[at] !== char; at++) if (char === '"' && text[at] === "\\") at++;
      if (at >= text.length) return false;
      atStart = false;
    } else if (atStart && /[*@`%|>]/.test(char)) return false;
    else atStart = char === ":" && /\s/.test(text[at + 1] ?? "");
  }
  return open.length === 0;
}

// Front matter that a lenient reader accepts and a YAML 1.2 reader refuses or reads differently. It judges top-level
// keys and their values; what is inside a nested map is not judged.
export function yamlNotes(text: string): YamlNote[] {
  const matter = readFrontMatter(text);
  if (!matter.present) return [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const notes: YamlNote[] = [];
  const nested = (line: string): boolean => /^(?:\s|-(?:\s|$))/.test(line);
  for (const number of matter.malformed) {
    let owner = number - 1;
    while (owner > 1 && (nested(lines[owner]) || !lines[owner].trim() || lines[owner].startsWith("#"))) owner--;
    if (OTHER_KEY.test(lines[owner])) continue;
    notes.push({ line: number, field: null, problem: "not a key and value, so a YAML 1.2 reader refuses the front matter" });
  }
  for (const [field, { line, malformed, repeated }] of matter.fields) {
    const add = (problem: string) => notes.push({ line, field, problem });
    if (repeated) {
      add("is given more than once, which YAML 1.2 does not allow");
      continue;
    }
    if (malformed) {
      add("is not valid YAML 1.2; put the whole value in quotes");
      continue;
    }
    const first = KEY_LINE.exec(lines[line - 1])?.[1] ?? "";
    if (/^[|>]/.test(first)) continue;
    const rest: string[] = [];
    for (let at = line; at < matter.end - 1 && (nested(lines[at]) || !lines[at].trim()); at++) rest.push(lines[at]);
    const value = first.startsWith("#") ? "" : first.replace(/\s#.*$/, "");
    if (rest.some((item) => /^\t\s*[^\s#]/.test(item))) add("has a line indented with a tab, which YAML 1.2 does not allow; use spaces");
    else if (/^[[{]/.test(value)) {
      if (!wholeFlow([first, ...rest].join("\n"))) add("starts like a YAML list or map but is not one whole list or map; put the whole value in quotes");
    } else if (value.startsWith("*")) add("starts with *, which YAML 1.2 reads as a link to another value; put the whole value in quotes");
    else if (YES_NO_WORD.test(value) && rest.every((item) => !item.trim())) add("is a yes/no word, which YAML 1.2 reads as text and older readers as true or false; write true or false, or quote it");
  }
  return notes.sort((a, b) => a.line - b.line);
}

interface AgentTools {
  label: string;
  // Words no ordinary text holds, so naming one anywhere outside a code block names the tool.
  distinct: string[];
  // Ordinary words, or names other programs use too, which count only in a tools field or as "the X tool".
  plain: string[];
}

// Sources: Claude Code's tools reference, read 2026-12-22; Codex's own tool names; Antigravity's as agy plugin validate
// 1.5 gives them (see ANTIGRAVITY_TOOLS in plugin-parts.ts). Other agents accept several spellings or do not document
// theirs, so they are never judged.
const TOOLS: Record<string, AgentTools> = {
  claude: {
    label: "Claude Code",
    distinct: ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "NotebookEdit", "MultiEdit", "WebFetch", "WebSearch", "ToolSearch"],
    plain: ["Bash", "Read", "Write", "Edit", "Grep", "Glob", "Task", "Agent", "Skill"],
  },
  codex: {
    label: "Codex",
    distinct: ["apply_patch", "update_plan", "spawn_agent", "request_user_input", "exec_command", "write_stdin"],
    plain: [],
  },
  antigravity: {
    label: "Antigravity",
    distinct: ["replace_file_content", "multi_replace_file_content", "write_to_file", "find_by_name", "read_url_content", "invoke_subagent"],
    plain: ["run_command", "view_file", "grep_search"],
  },
};

const DISTINCT_NAMES = new RegExp(`(?<![\\w.-])(?:${Object.values(TOOLS).flatMap(({ distinct }) => distinct).join("|")})(?![\\w-])`, "g");
const TOOL_FIELDS = ["allowed-tools", "allowed_tools", "tools"];

// Tools of one agent named in text that another agent also reads. An agent whose own tools the text names too is left
// out, since the text already speaks to it.
export function toolNotes(text: string): ToolNote[] {
  const matter = readFrontMatter(text);
  const named = new Map<string, number>();
  const name = (tool: string, line: number) => {
    if (!named.has(tool)) named.set(tool, line);
  };
  for (const key of TOOL_FIELDS) {
    const field = matter.fields.get(key);
    if (!field) continue;
    const words = (field.list?.join(" ") ?? frontMatterText(matter, key) ?? "").replace(/\([^)]*\)/g, " ").split(/[\s,]+/);
    for (const word of words) name(word, field.line);
  }
  let fence: string | null = null;
  for (const [at, line] of text.split(/\r?\n/).entries()) {
    if (at < matter.end) continue;
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (fence === null || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence === null ? mark : null;
      continue;
    }
    if (fence !== null) continue;
    for (const [tool] of line.matchAll(DISTINCT_NAMES)) name(tool, at + 1);
    for (const match of line.matchAll(/`?\b([A-Za-z_]+)\b`? tools?\b/g)) name(match[1], at + 1);
  }
  const used = Object.entries(TOOLS).map(([agent, { label, distinct, plain }]) => ({ agent, label, tools: [...named.keys()].filter((tool) => distinct.includes(tool) || plain.includes(tool)) }));
  return used.filter(({ tools }) => tools.length > 0).map(({ agent, label, tools }) => ({
    line: Math.min(...tools.map((tool) => named.get(tool)!)),
    ownerLabel: label,
    tools,
    lackedBy: used.filter((other) => other.agent !== agent && other.tools.length === 0).map((other) => other.agent),
  }));
}
