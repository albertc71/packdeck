import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { studioOwnership } from "./import-draft.ts";
import type { CheckReport } from "./checks.ts";
import { AGENTS } from "./compatibility.ts";
import { credentialIn, credentialName, HTML_BLOCK, markdownBlocks, maskedPath, RAW_HTML, RAW_OPEN } from "./credential-check.ts";
import { pluginEffects } from "./plugins.ts";
import { readPlain, readPlainYielding, routeLeaf, sameEntry } from "./paths.ts";
import { renderPrompt, type PromptId } from "./prompts.ts";
import { FILES_REPLY_LIMITS } from "./replies.ts";
import { PackdeckError, visible } from "./store.ts";

export { credentialIn, credentialName, maskedPath, visible };
import type { AgentId } from "./types.ts";

// What a request may share. The caps match a files reply, so a fix request can always carry back every file a
// build reply could hold.
export const SHARE_LIMITS = { files: 200, fileBytes: FILES_REPLY_LIMITS.fileBytes, totalBytes: FILES_REPLY_LIMITS.totalBytes };

export interface SharedFile {
  path: string;
  text: string;
}

export interface Omitted {
  path: string;
  reason: string;
}

export function assertNoCredential(text: string, what: string): void {
  if (credentialIn(text)) throw new PackdeckError(`${what} looks like it holds a credential, such as a token or private key; remove it first`);
}

// The BOM belongs to the saved bytes but not to the first settings key.
function unsafeText(text: string, relative: string): string | undefined {
  const screened = text.replace(/^\uFEFF/, "");
  if (credentialIn(screened, relative)) return "looks like it holds a credential";
  if (ambiguousPathIn(screened)) return `it ${AMBIGUOUS_PATH}`;
}

// Reads the chosen files under root for sharing. Only regular UTF-8 text files within the caps are shared, never
// through a link; everything else is listed as left out with the reason.
export function shareFiles(root: string, relatives: string[], verified?: { boundary: string; observed: Map<string, fs.BigIntStats>; owner: ReturnType<typeof studioOwnership> }): { shared: SharedFile[]; omitted: Omitted[] } {
  const shared: SharedFile[] = [];
  const omitted: Omitted[] = [];
  let total = 0;
  // ignoreBOM keeps a leading byte-order mark in the shared text, so a file handed back as shown is saved byte for
  // byte; the request shows the mark as an escape.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const ordered = [...relatives].sort();
  if (verified) ordered.sort((a, b) => Number(b === "SKILL.md") - Number(a === "SKILL.md"));
  for (const relative of ordered) {
    const leave = (reason: string) => omitted.push({ path: maskedPath(relative), reason });
    if (credentialName(relative)) { leave("a file that holds credentials by name"); continue; }
    if (credentialIn(relative)) { leave("its path looks like it holds a credential"); continue; }
    const file = path.join(root, ...relative.split("/"));
    if (verified && !verified.owner.owns(file, false)) continue;
    const seen = verified?.observed.get(file);
    let stat: fs.Stats | fs.BigIntStats;
    try { stat = seen ?? fs.lstatSync(file); } catch { leave("missing"); continue; }
    if (!stat.isFile()) { leave("not a regular file"); continue; }
    if (stat.size > SHARE_LIMITS.fileBytes) { leave(`over ${SHARE_LIMITS.fileBytes} bytes`); continue; }
    if (verified && (!seen || total + Number(seen.size) > SHARE_LIMITS.totalBytes)) { leave("over the copy size limit or not inventoried"); break; }
    let text: string;
    try {
      const bytes = verified && seen ? readPlain(file, verified.boundary, seen, (fd) => {
        const bytes = Buffer.alloc(Number(seen.size) + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null);
          if (!n) break;
          offset += n;
        }
        if (offset !== Number(seen.size)) throw new Error("file size changed");
        return bytes.subarray(0, offset);
      }) : fs.readFileSync(file);
      text = decoder.decode(bytes);
    } catch { leave(verified ? "unreadable or not UTF-8 text" : "not UTF-8 text"); continue; }
    if (relative === "SKILL.md") verified?.owner.entryPoint(text);
    if (text.includes("\0")) { leave("not text"); continue; }
    const reason = unsafeText(text, relative);
    if (reason) { leave(reason); continue; }
    if (shared.length >= SHARE_LIMITS.files) { leave(`more than ${SHARE_LIMITS.files} files`); continue; }
    const size = Buffer.byteLength(text, "utf8");
    if (total + size > SHARE_LIMITS.totalBytes) { leave(`over ${SHARE_LIMITS.totalBytes} bytes in total`); continue; }
    total += size;
    shared.push({ path: relative, text });
  }
  return { shared, omitted };
}

const ATTACHMENT_BYTES = 128 * 1024;
const ATTACHMENT_ENTRIES = 512;
const ATTACHMENT_DEPTH = 8;

export async function shareSkillFiles(root: string, boundary: string, pause: () => Promise<void>, owner: ReturnType<typeof studioOwnership>): Promise<{ shared: SharedFile[]; omitted: Omitted[] }> {
  const rejected = new PackdeckError("the attached skill is not a readable plain folder or changed while being read; choose it again");
  const shared: SharedFile[] = [], omitted: Omitted[] = [];
  const observed = new Map<string, fs.BigIntStats>();
  const buffer = Buffer.alloc(ATTACHMENT_BYTES + 1);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0, entries = 0;
  const visit = async (folder: string, parents: string[]): Promise<void> => {
    const before = routeLeaf(folder, boundary);
    if (!before?.isDirectory()) throw rejected;
    observed.set(folder, before);
    const dir = fs.opendirSync(folder);
    try {
      if (!sameEntry(before, routeLeaf(folder, boundary))) throw rejected;
      const children: fs.Dirent[] = [];
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        await pause();
        if (++entries > ATTACHMENT_ENTRIES) throw new PackdeckError(`the attached skill has more than ${ATTACHMENT_ENTRIES} entries`);
        if (entry.name !== ".git") children.push(entry);
      }
      if (parents.length && children.some((entry) => entry.name === "SKILL.md")) {
        omitted.push({ path: maskedPath(parents.join("/")), reason: "belongs to another skill" });
        return;
      }
      // Give the entry point the first use of the shared byte budget, then use a stable file order on every preview.
      children.sort((a, b) => Number(b.name === "SKILL.md") - Number(a.name === "SKILL.md") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const entry of children) {
        await pause();
        const names = [...parents, entry.name];
        const relative = names.join("/");
        const leave = (reason: string) => omitted.push({ path: maskedPath(relative), reason });
        const full = path.join(folder, entry.name);
        if (!owner.owns(full, entry.isDirectory())) { leave("belongs to another skill or plugin part"); continue; }
        if (credentialName(relative) || credentialIn(relative)) { leave("a name that may hold credentials"); continue; }
        if (entry.isDirectory() && names.length <= ATTACHMENT_DEPTH) { await visit(full, names); continue; }
        if (!entry.isFile()) { leave(entry.isDirectory() ? "folder is too deep" : "not a plain file"); continue; }
        const seen = routeLeaf(full, boundary);
        if (!seen?.isFile() || seen.nlink !== 1n) { leave("not a plain file"); continue; }
        if (seen.size > BigInt(ATTACHMENT_BYTES - bytes)) { leave("over the attachment size limit"); continue; }
        observed.set(full, seen);
        const count = await readPlainYielding(full, boundary, seen, async (fd) => {
          let offset = 0;
          const limit = ATTACHMENT_BYTES - bytes + 1;
          while (offset < limit) {
            await pause();
            const n = fs.readSync(fd, buffer, offset, limit - offset, null);
            if (!n) break;
            offset += n;
          }
          return offset;
        });
        bytes += count;
        if (bytes > ATTACHMENT_BYTES) throw rejected;
        let text: string;
        try { text = decoder.decode(buffer.subarray(0, count)); } catch { leave("not UTF-8 text"); continue; }
        if (text.includes("\0")) { leave("not text"); continue; }
        if (relative === "SKILL.md") owner.entryPoint(text);
        const reason = unsafeText(text, relative);
        if (reason) { leave(reason); continue; }
        shared.push({ path: relative, text });
      }
    } finally { dir.closeSync(); }
  };
  try {
    await visit(root, []);
    for (const [place, seen] of observed) {
      await pause();
      if (!sameEntry(seen, routeLeaf(place, boundary))) throw rejected;
    }
  } catch (error) {
    await pause();
    if (error instanceof PackdeckError) throw error;
    throw rejected;
  }
  if (!shared.some((file) => file.path === "SKILL.md")) throw new PackdeckError("the attached skill has no shareable SKILL.md");
  return { shared: shared.sort((a, b) => a.path.localeCompare(b.path)), omitted: omitted.sort((a, b) => a.path.localeCompare(b.path)) };
}

export function agentLabels(agents: AgentId[]): string {
  return AGENTS.filter((agent) => agents.includes(agent.id)).map((agent) => agent.label).join(", ");
}

// Only Packdeck's own findings go out, as the current scan reports them: never earlier AI findings or replies.
// Given the files a request shares, only findings about one of those files go out: a finding about another file,
// or about no single file such as a name clash with the library, can quote or name what is not shared.
// A clash with a skill already in the library names that other pack, which is not part of this draft: the request
// keeps what to do about it and leaves the other pack out.
const LIBRARY_CLASH = "The library already has another skill with this name, and one profile cannot hold both. A fix reply keeps this name, so leave the name as it is; renaming the skill takes a whole new reply without the fix mark.";
// A file's link into another skill names that skill's folder, which a request may not share; the request keeps what
// to do about the link and leaves the folder out. The match starts at the first such phrase, so a link written to
// look like one loses more words, never fewer.
const NEEDED_FOLDER = /, which belongs to the skill in [^]*$/;
const NEEDED_SKILL = ", which belongs to another skill and is saved only when that skill is chosen too.";
// The checks name a link target up to its first space, so a local one such as </Angle Budget.md> is named /Angle: the
// start of a private name no path rule can tell from a slash command. A local target is written as <local path>, and
// so is any target from the root, system folders included: </usr Private/plan.md> is named /usr.
const OUTSIDE_TARGET = /^(Line \d+ refers to )([^]*)(, which is outside the skill and is not saved with it\.)$/;
const libraryClash = (finding: CheckReport["findings"][number]) => finding.rule === "name-clash" && finding.file === null && !finding.clash;

// A fix request, given the skills whose files it shares, also takes the name clashes among those skills or with the
// library, and the findings about a shared skill's folder, such as its size, since the reply must clear them too. A
// clash that involves a skill it does not share, such as one inside a plugin's commands folder, names that skill,
// so it stays on this computer.
export function findingsText(checks: CheckReport | null, sharedFiles?: string[], sharedSkills?: string[]): string {
  if (!checks) return "[]";
  const forFix = sharedSkills !== undefined;
  const inScope = (finding: CheckReport["findings"][number]) => {
    if (!sharedFiles) return true;
    if (finding.file === null) {
      if (!sharedSkills || finding.rule !== "name-clash") return false;
      const involved = finding.clash ?? (finding.skill === null ? [] : [finding.skill]);
      return involved.length > 0 && involved.every((code) => sharedSkills.includes(code));
    }
    return sharedFiles.includes(finding.file) || (forFix && sharedFiles.some((file) => file.startsWith(`${finding.file}/`)));
  };
  // A review leaves out a finding that names an ambiguous path; a fix keeps it, so the request is refused instead.
  const findings = checks.findings.filter((finding) => inScope(finding) && !credentialIn(finding.message) && (forFix || !ambiguousPathIn(finding.message)));
  return JSON.stringify(findings.map((finding) => ({
    rule: finding.rule,
    severity: finding.severity,
    blocking: Boolean(finding.blocking),
    file: finding.file,
    line: finding.line,
    message: libraryClash(finding) ? LIBRARY_CLASH : finding.needs ? finding.message.replace(NEEDED_FOLDER, NEEDED_SKILL)
      : finding.rule === "outside-skill" ? finding.message.replace(OUTSIDE_TARGET, (whole, before: string, named: string, after: string) => localDestination(named) || /^\\?\//.test(named) ? `${before}<local path>${after}` : whole) : finding.message,
  })), null, 2);
}

export function filesText(files: SharedFile[]): string {
  return JSON.stringify(files, null, 2);
}

export interface DraftRequest {
  revision?: string;
  id: string;
  kind: "build" | "fix" | "revise" | "security" | "compatibility";
  prompt: { id: PromptId; version: number; text: string };
  // Of prompt.text as UTF-8. packdeck send renders the request again and refuses any other text.
  sha256: string;
  bytes: number;
  shared: { path: string; bytes: number }[];
  omitted: Omitted[];
  reply: string;
}

// Paths that name a place on some computer rather than in the draft: any Windows drive or network path, and any
// absolute Unix path of two or more parts outside the shared system folders, so /usr/bin/env stays. After a Unix
// path's first part a backslash also separates, since a name may follow it written either way. A folder inside
// a path may hold spaces, as in C:\Program Files\Acme Corp\notes or /My Files/notes/plan, since a separator follows
// it, the first folder of a Unix path included. The last part ends
// at a space, quote or bracket, unless up to three more spaced words end in a file extension, as in
// C:\Notes\secret plan.md; a sentence's closing dot stays. An extension holds a letter, so v1.2 is not one. A home
// path such as ~/notes/plan or ~morgan/notes, a path from the root of the current drive such as \Users\morgan\notes,
// and a file URL such as file:///home/morgan/notes are local too, as the checks read them. A quoted path of any of
// these kinds is replaced up to its closing quote, spaces and all.
const SEP = String.raw`(?:\\+|/)`;
const WORD_END = String.raw`[^\s"'<>|*?\\/:]*[^\s"'<>|*?\\/:.,;]`;
const WORD = String.raw`[^\s"'<>|*?\\/:]+`;
const EXTENSION = String.raw`\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}`;
const LAST = String.raw`(?:(?:${WORD} +){0,3}${WORD}${EXTENSION}(?=[.,;!?)\]]*(?:[\s"'<>|*?\\/:]|$))|${WORD_END})`;
const INNER = String.raw`[^"'<>|*?\\/:\r\n\t]*[^\s"'<>|*?\\/:]`;
const FIRST = String.raw`[^\s"'<>|*?\\/:]+`;
// A Mac or Linux folder name may hold any mark but a slash, such as a colon, quote or question mark; the first
// folder of an unquoted Unix path is read that way, so the path is found whole rather than missed.
// It stops at the stand-in that keeps a genuine closing tag, which is markup beside the path, not part of its name:
// only a whole stand-in, as keptClosers writes it, never the same characters in the text, which it has tokenized.
const STAND_IN = String.raw`<\uE000\d+\uE000(?:\r?\n)*>`;
const POSIX_FIRST = String.raw`(?:(?!${STAND_IN})[^\\/\r\n\t])*[^\s\\/]`;
// A system folder's name ends at a separator or the end of the path: a first folder may hold spaces, so a name such
// as /usr Private/plan.md is a private folder that only starts with a system word.
const SYSTEM = "(?:usr|bin|sbin|etc|dev|proc|sys|lib|lib64)(?=/|$)";
const HOME = String.raw`~[A-Za-z0-9_.-]*`;
const QUOTED = 0;
// A Markdown link destination in angle brackets, as in [notes](</ledger.md>) or [notes]: </srv/My Files/x.md>, ends
// at its closing bracket, so a local one is cleaned whole, however many folders it names. Markdown allows spaces and
// one line break before the opening bracket, as in [notes]( </ledger.md>), and the next line may carry its block
// quote markers. A backslash before a mark escapes it, so \> is part of the name, not its end, while a backslash
// before a letter is a Windows separator, so <\Plans.md> names a file at the root of the current drive. A destination that does not close on its line is not a link, and is read
// as any other path, so a name running on after it has no known end.
const ESCAPABLE = String.raw`[!-/:-@[-\x60{-~]`;
const AT_LINK = String.raw`\](?:\(|:)[ \t]*(?:\r?\n(?:[ \t]*>)*[ \t]*)?`;
const AT_ANGLE_LINK = String.raw`(?<=${AT_LINK}<)`;
// A root's first folder may start with a space, any Unicode space included, when the path is bounded, as in
// </ My Files> or "/ My Files", whose closing mark ends it; an unbounded root needs a mark after it, so prose such
// as [x](/ y) is not read as a path.
const SPACES = String.raw`[^\S\r\n]*`;
const localRoot = (after: string) =>
  String.raw`(?:/(?!${SYSTEM})(?=${after})|${HOME}${SEP}|[A-Za-z]:${SEP}|\\{2,}|\\(?!${ESCAPABLE})(?=${after})|file:)`;
const ANGLE_LINK = new RegExp(String.raw`${AT_ANGLE_LINK}(?:\\${ESCAPABLE}|\\(?!${ESCAPABLE})|[^<>\\\r\n])+(?=>)`, "g");
// The whole destination is read first, then judged as written and with its escapes read, so <\/srv/plan.md> is
// local too. One that opens with a local root, escaped or not, and does not close on its line has no known end.
const LOCAL_START = new RegExp(String.raw`^${localRoot(String.raw`[^\s>]`)}`, "i");
const BOUNDED_START = new RegExp(String.raw`^${localRoot(String.raw`${SPACES}[^\s>]`)}`, "i");
const unescaped = (destination: string) => destination.replace(new RegExp(String.raw`\\(${ESCAPABLE})`, "g"), "$1");
const localDestination = (destination: string, start = LOCAL_START) => start.test(destination) || start.test(unescaped(destination));
const cleanAngle = (destination: string) => localDestination(destination, BOUNDED_START) ? "<local path>" : destination;
// A path in angle brackets outside a link, as in </My Private>, ends at its bracket too, so a local one is cleaned
// whole even when it names a single folder. A closing tag stays: a tag name alone, such as </b>, or a namespaced
// one, such as </svg:path>, that closes an opening tag still open before it; a colon is otherwise a mark a folder
// name may hold. A self-closing tag such as <svg:path/>, or one that never reaches its bracket, opens nothing.
// A tag may run over lines and end with XML white space - a space, tab or line break, never another kind of space -
// before its bracket, as in <svg:rect\n x="1"> and </svg:rect >. Tag-shaped text that Markdown shows as text is not
// markup, so it opens and closes nothing: inside an HTML comment, a code span, a fenced or indented code block as
// Markdown reads them in quotes and lists, escaped as \<svg:path>, or written as a link's destination, as in
// [x](</svg:path>). A comment or fence that never closes runs to the end of its text or container; a backtick run
// with no later run of the same length is plain text, so a tag after it is markup.
// Markup is classified on the text as written, before any path in it is cleaned: cleaning a path in an attribute
// writes <local path>, whose brackets would otherwise hide the tag that holds it and so its closing tag.
const ANGLE_PATH = new RegExp(String.raw`(?<=<)(?:\\${ESCAPABLE}|\\(?!${ESCAPABLE})|[^<>\\\r\n])+(?=>)`, "g");
const CLOSING_TAG = /^\/[A-Za-z][A-Za-z0-9-]*[ \t]*$/;
const NAMESPACED_TAG = new RegExp(String.raw`<(?<closing>\/?)(?<name>[A-Za-z_][\w.-]*:[A-Za-z_][\w.-]*)(?=[ \t\r\n/>])(?<rest>[^<>]*)>`, "y");
// A start tag read whole, quoted attribute values included, so tag-shaped text inside a value is no markup. Attribute
// names cannot hold `<`, which also bounds each attempt at the next `<`.
const START_TAG = new RegExp(String.raw`<(?<name>[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)(?:[ \t\r\n]+[^\s"'<>/=]+(?:[ \t\r\n]*=[ \t\r\n]*(?:"[^"]*"|'[^']*'|[^\s"'=<>\`]+))?)*[ \t\r\n]*\/?>`, "y");
// Whether the bracket at at opens a link destination, as AT_LINK reads it, walked back by hand so a long run of
// spaces before it is read once.
function opensLink(text: string, at: number): boolean {
  let i = at - 1;
  while (i >= 0 && (text[i] === " " || text[i] === "\t" || text[i] === ">")) i--;
  if (text[i] === "\n") {
    i -= text[i - 1] === "\r" ? 2 : 1;
    while (i >= 0 && (text[i] === " " || text[i] === "\t")) i--;
  } else if (text.slice(i + 1, at).includes(">")) return false;
  return (text[i] === "(" || text[i] === ":") && text[i - 1] === "]";
}
// A link title is data of its link, not markup: its tags pair with nothing outside it. A title counts only where
// the cleaner below finds the link complete, with the one reading of a destination and of the title and end after
// it, quote markers and block boundaries included, and only where a label stands before the bracket: an inline
// link's text, or a reference definition's label at the start of its line. The label, destination and title all stay
// within the block holding the bracket, and a destination on a later line carries the label's quote markers or
// none. Anything else stays text, so its tags count as before. The result is where the link ends, or -1.
// Plain destinations are read through plainDestinations, which reads each run of text without spaces once.
const ANGLE_DESTINATION = new RegExp(String.raw`<(?:\\${ESCAPABLE}|\\(?!${ESCAPABLE})|[^<>\\\r\n])*>`, "y");
const AT_LINK_START = new RegExp(AT_LINK, "y");
const LABEL_LIMIT = 1000;
type Label = { at: number; inner: boolean };
function titledLinkEnd(text: string, at: number, quotesAt: (position: number) => number, plainAt: PlainAt, ceiling: number, label: Label | undefined): number {
  const reference = text[at + 1] === ":";
  if (!label || (reference && (label.inner || at - label.at > LABEL_LIMIT || !startsLine(text, label.at)))) return -1;
  AT_LINK_START.lastIndex = at;
  const start = AT_LINK_START.exec(text);
  if (!start) return -1;
  const from = at + start[0].length;
  if (from >= ceiling) return -1;
  // The quote markers are read in source order, the label's line before the destination's.
  const labelQuotes = quotesAt(at);
  const quotes = quotesAt(from);
  if (quotes !== 0 && quotes !== labelQuotes) return -1;
  let destination: number;
  if (text[from] === "<") {
    ANGLE_DESTINATION.lastIndex = from;
    if (!ANGLE_DESTINATION.test(text)) return -1;
    destination = ANGLE_DESTINATION.lastIndex;
  } else {
    if (/\s/.test(text[from])) return -1;
    const plain = plainAt(from);
    if (plain.depth > 0 || plain.at === from) return -1;
    destination = plain.at;
  }
  const end = linkEnd(reference, quotes);
  end.lastIndex = destination;
  const found = end.exec(text);
  if (!found?.indices?.groups?.title || end.lastIndex > ceiling) return -1;
  return end.lastIndex;
}
function startsLine(text: string, at: number): boolean {
  let k = at - 1;
  while (k >= 0 && (text[k] === " " || text[k] === "\t" || text[k] === ">")) k--;
  return k < 0 || text[k] === "\n";
}
// Where a destination without angle brackets ends from each place a link opens it, as plainDestination reads it, for
// positions that only move forward. Every start inside one run of text without spaces reaches the same end of the run,
// or a closing parenthesis that no parenthesis since the start opened, so the run is read once, from its end back: a
// start that sits at depth d ends at the first later place the depth falls to d - 1.
type PlainAt = (from: number) => { at: number; depth: number };
function plainDestinations(text: string): PlainAt {
  let first = 0;
  let last = -1;
  let ends: Int32Array = new Int32Array(0);
  let depths: Int32Array = new Int32Array(0);
  let finalDepth = 0;
  const read = (from: number) => {
    const marks: number[] = [];
    let depth = 0;
    let at = from;
    for (; at < text.length; at++) {
      const char = text[at];
      if (char === "\\" && ESCAPED.test(text[at + 1] ?? "")) { marks.push(depth, depth); at++; continue; }
      if (/[\s<>]/.test(char)) break;
      if (char === "(") depth++;
      else if (char === ")") depth--;
      marks.push(depth);
    }
    first = from;
    last = at;
    finalDepth = depth;
    depths = Int32Array.from(marks);
    ends = new Int32Array(at - from + 1).fill(-1);
    const firstAt = new Map<number, number>();
    for (let i = at - from - 1; i >= 0; i--) {
      const before = i === 0 ? 0 : depths[i - 1];
      firstAt.set(depths[i], i);
      ends[i] = firstAt.get(before - 1) ?? -1;
    }
  };
  return (from) => {
    if (from < first || from > last || last === -1) read(from);
    const index = from - first;
    const before = index === 0 ? 0 : depths[index - 1];
    const closing = ends[index];
    return closing === -1 ? { at: last, depth: finalDepth - before } : { at: first + closing, depth: 0 };
  };
}
// The namespaced closing tags that close a tag still open before them, found in one pass from the start. Code blocks
// are skipped whole, a code span closes within its own block as Markdown reads it, and a backtick run looks up the next run of its length in a list made once, so each part of the
// text is read a fixed number of times however many unmatched runs it holds.
function namespacedClosers(text: string): { index: number; tag: string }[] {
  const { code, html, pre, breaks } = markdownBlocks(text, true);
  const runs = new Map<number, number[]>();
  let block = 0;
  let preRun = 0;
  for (const run of text.matchAll(/`+/g)) {
    while (block < code.length && code[block][1] <= run.index) block++;
    if (block < code.length && code[block][0] <= run.index) continue;
    while (preRun < pre.length && pre[preRun][1] <= run.index) preRun++;
    if (preRun < pre.length && pre[preRun][0] <= run.index) continue;
    const list = runs.get(run[0].length);
    if (list) list.push(run.index);
    else runs.set(run[0].length, [run.index]);
  }
  const seen = new Map<number, number>();
  const open = new Map<string, number>();
  const closers: { index: number; tag: string }[] = [];
  const marks = /<!--|[<\\`\[\]]/g;
  let mark: RegExpExecArray | null = null;
  let nextBreak = 0;
  const quotesAt = lineQuotes(text);
  const plainAt = plainDestinations(text);
  // The unmatched opening brackets of the block being read, innermost last, found in this one pass: a bracket in
  // a code span, a comment or an escape is skipped with them, so only real delimiters count.
  let labels: Label[] = [];
  let labelFloor = 0;
  const nextBreakAfter = (position: number) => { while (nextBreak < breaks.length && breaks[nextBreak] <= position) nextBreak++; };
  const syncLabels = (position: number) => {
    while (nextBreak < breaks.length && breaks[nextBreak] <= position) nextBreak++;
    const floor = nextBreak > 0 ? breaks[nextBreak - 1] : 0;
    if (floor !== labelFloor) { labelFloor = floor; labels = labels.filter((label) => label.at >= floor); }
  };
  block = 0;
  let htmlAt = 0;
  let preAt = 0;
  // Where each raw-text element's closing tag starts, found once, and how many of them the scan has passed.
  const rawEnds = new Map<string, number[]>();
  for (const close of text.matchAll(/<\/(script|style|textarea)(?=[\t\n\f\r >])/gi)) {
    const name = close[1].toLowerCase();
    const list = rawEnds.get(name);
    if (list) list.push(close.index);
    else rawEnds.set(name, [close.index]);
  }
  const rawSeen = new Map<string, number>();
  // The line holding the raw opener and its quote markers, read once per line however many openers it holds.
  let lineFrom = 0;
  let lineNext = text.indexOf("\n");
  let quotesLine = -1;
  let quotesHeld = 0;
  // The quote markers the owner of the line holding at strips from a line: the pre element's own count inside one, else
  // the line's leading markers.
  const quotesFor = (at: number, owned: number) => {
    if (at < lineFrom) { lineFrom = 0; lineNext = text.indexOf("\n"); quotesLine = -1; }
    while (lineNext !== -1 && lineNext < at) { lineFrom = lineNext + 1; lineNext = text.indexOf("\n", lineFrom); }
    if (lineFrom !== quotesLine) { quotesLine = lineFrom; quotesHeld = owned !== -1 ? owned : markersBetween(text, lineFrom, at); }
    return quotesHeld;
  };
  // The owner's content from a point to limit with each continuation line's quote markers stripped, built once per owner
  // extent and read at the offsets of the source: pieces pair each stripped line start with its source start.
  let view: { from: number; limit: number; quotes: number; content: string; pieces: [number, number][] } | null = null;
  const ownerView = (at: number, limit: number, quotes: number) => {
    if (view && view.limit === limit && view.quotes === quotes && view.from <= at) return view;
    const QUOTE = /[ \t]*>[ \t]?/y;
    const pieces: [number, number][] = [];
    let content = "";
    for (let pos = at; pos < limit;) {
      const lineEnd = text.indexOf("\n", pos);
      const end = lineEnd === -1 || lineEnd + 1 > limit ? limit : lineEnd + 1;
      pieces.push([content.length, pos]);
      content += text.slice(pos, end);
      pos = end;
      for (let seen = 0; seen < quotes && pos < limit; seen++) {
        QUOTE.lastIndex = pos;
        if (!QUOTE.test(text)) { pos = limit; break; }
        pos = QUOTE.lastIndex;
      }
    }
    view = { from: at, limit, quotes, content, pieces };
    return view;
  };
  const pieceAt = (pieces: [number, number][], at: number, by: 0 | 1) => {
    let low = 0;
    let high = pieces.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (pieces[mid][by] <= at) low = mid; else high = mid - 1;
    }
    return pieces[low];
  };
  // A start tag at at that ends before limit, read as its owner reads it: where the owner strips quote markers, the tag
  // is read on the owner's content whether or not the source holds a match, so a continuation line's marker is never
  // taken for the tag's own bracket and a tag inside pre may run to the owner's end.
  const tagAt = (at: number, limit: number, owned: number): { length: number; name: string } | null => {
    const quotes = owned !== -1 ? owned : quotesFor(at, -1);
    if (quotes <= 0) {
      START_TAG.lastIndex = at;
      const found = START_TAG.exec(text);
      return found && at + found[0].length <= limit ? { length: found[0].length, name: found.groups!.name } : null;
    }
    const { content, pieces } = ownerView(at, limit, quotes);
    const first = pieceAt(pieces, at, 1);
    START_TAG.lastIndex = first[0] + (at - first[1]);
    const read = START_TAG.exec(content);
    if (!read) return null;
    const last = pieceAt(pieces, START_TAG.lastIndex - 1, 0);
    return { length: last[1] + (START_TAG.lastIndex - last[0]) - at, name: read.groups!.name };
  };
  let commentEnd = text.indexOf("-->");
  for (let at = 0; at < text.length;) {
    while (block < code.length && code[block][1] <= at) block++;
    while (htmlAt < html.length && html[htmlAt][1] <= at) htmlAt++;
    const htmlStart = htmlAt < html.length ? html[htmlAt][0] : text.length;
    const blockStart = Math.min(block < code.length ? code[block][0] : text.length, htmlStart);
    if (blockStart <= at) { labels = []; at = htmlStart <= at ? html[htmlAt][1] : code[block][1]; continue; }
    if (!mark || mark.index < at) {
      marks.lastIndex = at;
      mark = marks.exec(text);
      if (!mark) break;
    }
    if (mark.index >= blockStart) { at = blockStart; continue; }
    // Inside a pre element HTML rules hold: its comments are comments and its tags are tags, while backticks, brackets,
    // escapes and Markdown links there are its text.
    while (preAt < pre.length && pre[preAt][1] <= mark.index) preAt++;
    const inPre = preAt < pre.length && pre[preAt][0] <= mark.index;
    if (inPre && mark[0] !== "<" && mark[0] !== "<!--") { at = mark.index + 1; continue; }
    at = mark.index;
    if (mark[0] === "<!--") {
      // An inline comment ends within its own block, as a block's text does not run into the next.
      nextBreakAfter(at);
      // The next close is found once for the comments before it, so a run of unfinished openers is not searched again each.
      if (commentEnd !== -1 && commentEnd < at + 4) commentEnd = text.indexOf("-->", at + 4);
      const end = commentEnd;
      const bound = inPre ? pre[preAt][1] : nextBreak < breaks.length ? breaks[nextBreak] : text.length;
      at = end !== -1 && end < Math.min(bound, blockStart) ? end + 3 : at + 4;
    } else if (mark[0] === "\\") {
      at += 2;
    } else if (mark[0] === "[") {
      syncLabels(at);
      labels.push({ at, inner: false });
      at++;
    } else if (mark[0] === "]") {
      syncLabels(at);
      const label = labels.pop();
      if (label && labels.length > 0) labels[labels.length - 1].inner = true;
      const ceiling = Math.min(nextBreak < breaks.length ? breaks[nextBreak] : text.length, blockStart);
      const end = titledLinkEnd(text, at, quotesAt, plainAt, ceiling, label);
      at = end === -1 ? at + 1 : end;
    } else if (mark[0] === "`") {
      let length = 1;
      while (text[at + length] === "`") length++;
      const starts = runs.get(length) ?? [];
      let next = seen.get(length) ?? 0;
      while (next < starts.length && starts[next] < at + length) next++;
      seen.set(length, next);
      while (nextBreak < breaks.length && breaks[nextBreak] <= at) nextBreak++;
      const limit = Math.min(nextBreak < breaks.length ? breaks[nextBreak] : text.length, blockStart);
      at = (next < starts.length && starts[next] < limit ? starts[next] : at) + length;
    } else if (RAW_OPEN.test(text.slice(at, at + 11))) {
      // A script, style or textarea element opened anywhere in a block is raw text to its closing tag, which must close
      // within the same block; what is inside is no markup, and an unclosed one is read as ordinary text.
      const name = RAW_OPEN.exec(text.slice(at, at + 11))![1].toLowerCase();
      const ends = rawEnds.get(name) ?? [];
      nextBreakAfter(at);
      // A blank line inside a pre element ends no element there, so its own end bounds what it holds.
      const limit = Math.min(inPre ? pre[preAt][1] : nextBreak < breaks.length ? breaks[nextBreak] : text.length, blockStart);
      // The closing tag is looked for only after the opening tag is complete, quoted attribute values included.
      const tag = tagAt(at, limit, inPre ? pre[preAt][2] : -1);
      const bodyAt = tag ? at + tag.length : -1;
      let n = rawSeen.get(name) ?? 0;
      // A closing tag that runs over lines is read on the owner's content, each continuation line without the quote
      // markers of the opener's line, and only candidates inside the owner are walked or passed.
      let close = -1;
      if (bodyAt !== -1) {
        const quotes = quotesFor(at, inPre ? pre[preAt][2] : -1);
        while (n < ends.length && ends[n] < limit) {
          if (ends[n] >= bodyAt) {
            close = closerEnd(text, ends[n] + 2 + name.length, quotes, limit);
            if (close !== -1) break;
          }
          n++;
        }
      }
      rawSeen.set(name, n);
      // A verified opening tag is one token whether or not a closer follows, so its attribute text is never read as markup;
      // the closer must fit the owning block whole.
      at = bodyAt === -1 ? at + 1 : close !== -1 ? close : bodyAt;
    } else {
      nextBreakAfter(at);
      // A blank line ends no element inside pre, so a tag there runs to the pre element's end, not the next break.
      const tagLimit = inPre ? Math.min(pre[preAt][1], blockStart) : nextBreak < breaks.length ? Math.min(breaks[nextBreak], blockStart) : blockStart;
      const start = inPre || !opensLink(text, at) ? tagAt(at, tagLimit, inPre ? pre[preAt][2] : -1) : null;
      if (start) {
        if (start.name.includes(":") && text[at + start.length - 2] !== "/") open.set(start.name, (open.get(start.name) ?? 0) + 1);
        at += start.length;
        continue;
      }
      NAMESPACED_TAG.lastIndex = at;
      const tag = NAMESPACED_TAG.exec(text);
      if (!tag || !tag.groups!.closing || (!inPre && opensLink(text, at))) { at++; continue; }
      const name = tag.groups!.name;
      // A closer's bracket is read on its owner's content within the tag's limit, so a continuation line's quote marker
      // or a bracket past the owner never completes it. A rejected opener or closer is ordinary text, read on, so
      // delimiters inside it still count; an opener counts toward pairing only when the owner-aware reader verified it.
      const end = closerEnd(text, at + 2 + name.length, quotesFor(at, inPre ? pre[preAt][2] : -1), tagLimit, /[\t\r ]/);
      if (end === -1) { at++; continue; }
      if ((open.get(name) ?? 0) > 0) {
        open.set(name, open.get(name)! - 1);
        closers.push({ index: at, tag: text.slice(at, end) });
      }
      at = end;
    }
  }
  return closers;
}
// Each closer is held out of path cleaning by a stand-in in its place, an angle-bracketed mark no path pattern reads
// as a path and none runs through, with the closer's own line breaks so cleaning still never crosses a line. The text
// around it stays whole, so a link holding a closer in its title is still read as complete. A stand-in that cleaning
// took into a cleaned path goes with it. The mark may already be in the text, so each such character is written as a
// token of its own, which no closer's stand-in can be mistaken for, and put back after cleaning.
const KEPT = "\uE000";
const KEPT_TOKEN = /<\uE000(\d+)\uE000(?:\r?\n)*>|\uE000(\d+)\uE001/g;
function keptClosers(text: string): { text: string; restore: (cleaned: string) => string } {
  const closers = namespacedClosers(text);
  if (closers.length === 0 && !text.includes(KEPT)) return { text, restore: (cleaned) => cleaned };
  const parts = [...closers.map(({ index, tag }) => ({ index, tag, mark: true })), ...[...text.matchAll(/\uE000/g)].map((found) => ({ index: found.index, tag: KEPT, mark: false }))].sort((left, right) => left.index - right.index);
  let kept = "";
  let at = 0;
  parts.forEach(({ index, tag, mark }, n) => {
    kept += text.slice(at, index) + (mark ? `<${KEPT}${n}${KEPT}${(tag.match(/\r?\n/g) ?? []).join("")}>` : `${KEPT}${n}\uE001`);
    at = index + tag.length;
  });
  return { text: kept + text.slice(at), restore: (cleaned) => cleaned.replace(KEPT_TOKEN, (_, closer: string | undefined, literal: string | undefined) => parts[Number(closer ?? literal)].tag) };
}
// A destination written without angle brackets, as in [notes](/Plans.md) or [notes]: \Plans.md, holds no space and
// may hold parentheses that balance, nested as deep as they go, as in [notes](/Plans(2026(draft)).md). It is read
// whole, one folder or many, only when the link is complete after it: an inline link closes, after an optional title
// that closes, and a reference definition ends its line the same way. Any other text, such as
// [x](/srv/My Plans.md) or [x](/Plans.md "unfinished, starts a local path with no known end, as an unclosed
// angle-bracket destination does.
// Markdown allows one line break before a title and before the closing parenthesis, and a title may run over lines,
// so a link wrapped that way is complete. Each such line must stay in the link's block: it carries the same quote
// markers as the destination's line, or none as a lazy continuation, and starts no new block - a blank line, a
// deeper quote, a heading, a fence, a list item, a rule or an HTML block that may break into a paragraph (a comment,
// a processing instruction, a declaration, a raw element's opening tag such as <pre>, or one of Markdown's block
// tags, opening or closing, in any letter case) - whose punctuation could otherwise close the link. A raw element's
// closing tag, such as </pre>, starts no block, so a title may continue onto it.
const PLAIN_START = new RegExp(String.raw`${AT_LINK}(?![<\s])`, "g");
const ESCAPED = new RegExp(String.raw`^${ESCAPABLE}$`);
const ENDS = new Map<string, RegExp>();
function linkEnd(reference: boolean, depth: number): RegExp {
  const key = `${reference}:${depth}`;
  const cached = ENDS.get(key);
  if (cached) return cached;
  // At depth zero a line carrying a quote marker is a deeper quote, a new block, so only an unmarked line continues.
  const marks = depth === 0 ? String.raw`(?![ \t]*>)` : String.raw`(?:(?:[ \t]*>){${depth}}|(?![ \t]*>))`;
  const line = String.raw`\r?\n${marks}(?![ \t]*(?:\r?\n|$|>|#{1,6}(?:[ \t]|$)|\x60{3}|~{3}|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|[-=]+[ \t]*(?:\r?\n|$)|(?:[*_][ \t]*){3,}(?:\r?\n|$)|<(?:!(?:--|\[CDATA\[|[A-Za-z])|\?|(?:${RAW_HTML})(?=[\s>]|$)|\/?(?:${HTML_BLOCK})(?=[\s/>]|$))))`;
  const space = String.raw`[ \t]*(?:${line}[ \t]*)?`;
  // A backslash escapes a mark but not a line break, which passes the block check like any other.
  const title = String.raw`(?:"(?:\\[^\r\n]|\\(?=\r?\n)|[^"\\\r\n]|${line})*"|'(?:\\[^\r\n]|\\(?=\r?\n)|[^'\\\r\n]|${line})*'|\((?:\\[^\r\n]|\\(?=\r?\n)|[^()\\\r\n]|${line})*\))`;
  const end = new RegExp(String.raw`(?:(?=\s)${space}(?<title>${title}))?${reference ? String.raw`[ \t]*(?:\r?\n|$)` : String.raw`${space}\)`}`, "iyd");
  ENDS.set(key, end);
  return end;
}
// A destination's root lies in its first characters: a home name's run, then a few more for the drive mark,
// separator and system folder. Judging only that much keeps each judgement short however long the line is, and an
// escaped root such as C\:\Plans.md is judged with its escapes read, as a complete destination is.
// Spaces stay in it, as a first folder may hold them, so /usr Private.md is not taken for the system folder /usr.
// A run of spaces on the line counts as one character, so padding such as </        Private.md cannot use up the
// prefix before the name that shows the root is local.
const LINK_PREFIX = /[A-Za-z0-9_.~$\\-]*(?:[^<>)\s]|[^\S\r\n]+(?![^\S\r\n])){0,16}/y;
function localStart(text: string, from: number, start = LOCAL_START): boolean {
  LINK_PREFIX.lastIndex = from;
  return localDestination(LINK_PREFIX.exec(text)?.[0] ?? "", start);
}
type Links = { open: boolean };
function quoteDepth(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    if (text[i] === ">") depth++;
    else if (text[i] !== " " && text[i] !== "\t") break;
  }
  return depth;
}
// An angle-bracket link that starts with a local root and was not cleaned, as one that closes is, has no known end.
const AT_ANGLE_OPEN = new RegExp(String.raw`${AT_LINK}<`, "g");
const openAngleLink = (text: string) => [...text.matchAll(AT_ANGLE_OPEN)].some((match) => localStart(text, match.index + match[0].length, BOUNDED_START));
// The quote markers on a line between two positions, list markers and indentation aside.
function markersBetween(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) {
    if (text[i] === ">") count++;
    else if (!/[ \t\-+*\d.)]/.test(text[i])) break;
  }
  return count;
}
// Where a raw-text closing tag whose name ends at from ends, or -1: whitespace, which may run over lines whose quote
// markers are stripped (as many as the opener's line held) with any list indentation, then the bracket, all before limit.
// An HTML closer also takes a form feed as white space; a namespaced XML closer passes space without it.
function closerEnd(text: string, from: number, quotes: number, limit: number, space = /[\t\f\r ]/): number {
  const QUOTE = /[ \t]*>[ \t]?/y;
  let at = from;
  while (at < limit) {
    const char = text[at];
    if (char === ">") return at + 1;
    if (char === "\n") {
      at++;
      for (let seen = 0; seen < quotes; seen++) {
        QUOTE.lastIndex = at;
        if (!QUOTE.test(text)) return -1;
        at = QUOTE.lastIndex;
      }
    } else if (space.test(char)) at++;
    else return -1;
  }
  return -1;
}
// The quote markers on the line holding a position, counted once per line however many links it holds, for
// positions that only move forward.
function lineQuotes(text: string): (position: number) => number {
  let lineStart = 0;
  let lineEnd = text.indexOf("\n");
  let quotes = -1;
  return (position) => {
    if (position < lineStart) { lineStart = 0; lineEnd = text.indexOf("\n"); quotes = -1; }
    while (lineEnd !== -1 && lineEnd < position) {
      lineStart = lineEnd + 1;
      lineEnd = text.indexOf("\n", lineStart);
      quotes = -1;
    }
    if (quotes === -1) quotes = quoteDepth(text, lineStart);
    return quotes;
  };
}
// Where a destination written without angle brackets, starting at from, ends: at a space, an angle bracket or the
// parenthesis that closes the link. depth is above zero when its parentheses stay open.
function plainDestination(text: string, from: number): { at: number; depth: number } {
  let depth = 0;
  let at = from;
  for (; at < text.length; at++) {
    const char = text[at];
    if (char === "\\" && ESCAPED.test(text[at + 1] ?? "")) at++;
    else if (char === "(") depth++;
    else if (char === ")" && depth-- === 0) break;
    else if (/[\s<>]/.test(char)) break;
  }
  return { at, depth };
}
// A destination without angle brackets that starts with a local root is cleaned when its link is complete, and
// otherwise marks the text as holding a link with no known end.
function plainLinks(text: string, links: Links): string {
  let result = "";
  let done = 0;
  // A link start inside a local destination already read is part of that destination, so the text is read once.
  let read = -1;
  const quotesAt = lineQuotes(text);
  for (const start of text.matchAll(PLAIN_START)) {
    const from = start.index + start[0].length;
    if (from <= read || !localStart(text, from)) continue;
    const quotes = quotesAt(from);
    const { at, depth } = plainDestination(text, from);
    read = at;
    const destination = text.slice(from, at);
    const end = linkEnd(start[0][1] !== "(", quotes);
    end.lastIndex = at;
    const complete = depth <= 0 && destination !== "" && end.test(text);
    if (!complete) links.open = true;
    if (!complete || !localDestination(destination)) continue;
    result += `${text.slice(done, from)}<local path>`;
    done = at;
  }
  return result + text.slice(done);
}
function angleLinks(text: string, links: Links = { open: false }): string {
  const linked = text.replace(ANGLE_LINK, cleanAngle);
  return plainLinks(linked.replace(ANGLE_PATH, (destination: string) => CLOSING_TAG.test(destination) ? destination : cleanAngle(destination)), links);
}
// A quoted path keeps its opening quote, so a link title holding one still reads as a title.
const quotedPaths = (text: string) => text.replace(LOCAL_PATHS[QUOTED], (...args) => `${(args.at(-1) as { q: string }).q}<local path>`);
const FILE_URL = 1;
// The paths that may run on into words, for the ambiguity rule below: file URL, drive, network, Unix, home and
// drive-root.
const UNQUOTED = [FILE_URL, 2, 3, 4, 5, 6];
// A quoted name straight under the root, as in "/Secret Plans.md" or "\Plans.md", is a path too when it reads as a
// file or folder name, holding a dot or any kind of space and none of the marks a Windows name cannot hold, its first one
// starting with a space or not, as in "/ Secret Plans.md"; a quoted slash
// command such as `/review` or a pattern such as "\s.*" stays as written.
const QUOTED_FILE = String.raw`(?=[^"'\x60<>|*?\\/\r\n]*(?:\.|[^\S\r\n]))[^"'\x60<>|*?\\/\r\n]+\k<q>`;
const LOCAL_PATHS = [
  new RegExp(String.raw`(?<q>\\*["'\x60])(?=[A-Za-z]:${SEP}|(?:\\{2,}|//)${FIRST}|/(?!${SYSTEM})(?=${SPACES}(?!\k<q>)\S)(?:(?:(?!\k<q>)[^\\/\r\n])+/|${QUOTED_FILE})|/root(?![\w-])|${HOME}${SEP}|\\(?!\\)(?:${SPACES}[A-Za-z0-9_$][A-Za-z0-9_$.-]+\\|(?=${SPACES}[A-Za-z0-9_$])${QUOTED_FILE})|file:)(?:(?!\k<q>)[^\r\n])*?(?=\k<q>)`, "g"),
  new RegExp(String.raw`\bfile:(?://[^\s/"'<>]*)?/[^\s"'<>]*?(?=[.,;:!?)\]]*(?:[\s"'<>]|$))`, "gi"),
  new RegExp(String.raw`(?<![\w~])[A-Za-z]:${SEP}(?:${INNER}${SEP})*(?:${LAST})?`, "g"),
  new RegExp(String.raw`(?<![\w:/\\~])(?:\\{2,}|//)(?:(?=\S)${INNER}(?=[\\/])|${FIRST})(?:${SEP}${INNER}(?=[\\/]))*(?:${SEP}${LAST})?`, "g"),
  // A first folder may hold spaces, as in /My Files/plan.md. Prose with a slash command and a later slash, as in
  // /review then A/B, reads the same way and is cleaned or held back as a path: a private path is never let through.
  // A closing tag, as in </b>, is not a path; a path in angle brackets, as in a Markdown link to </home/ann/x.md>, is.
  // Markdown may escape the leading slash or tilde, as in \/srv/plan.md, and JSON doubles that backslash; a
  // backslash after a word is a Windows separator instead, as in D:\Projects\/x.
  new RegExp(String.raw`(?<![\w.~$/\\-])\\*(?:(?<!<)|(?!/[A-Za-z][A-Za-z0-9-]*[ \t]*>))/(?!${SYSTEM})(?=\S)${POSIX_FIRST}(?:${SEP}${INNER}(?=[\\/]))*${SEP}${LAST}`, "g"),
  new RegExp(String.raw`(?<![\w.~$/\\-])\\*${HOME}(?:${SEP}${INNER}(?=[\\/]))*${SEP}${LAST}`, "g"),
  new RegExp(String.raw`(?<![\w.~$/\\:-])\\(?!\\)[A-Za-z0-9_$][A-Za-z0-9_$.-]+(?:${SEP}${INNER}(?=[\\/]))*${SEP}${LAST}`, "g"),
  new RegExp(String.raw`(?<![\w.~$/\\-])\\*/root(?![\w-])`, "g"),
];

// A local path written without quotes and followed on its line by more words, as in C:\Notes\Secret Plans then
// more, or /home/ann/plan.md for later: the words may be the rest of the name or the sentence, since a name may hold
// spaces and dots anywhere, so no cleaning can tell which part is private. Such text is never sent: a build or fix
// request is refused and a review leaves the file or finding out. A comma or semicolon may sit inside a name, as in
// file:///home/ann/Secret, Plans for later, so one followed by more words leaves the end unknown too. A word may
// start with a dot or other punctuation, as in /home/ann/Secret .plans, so punctuation joined to more text after
// the space is a word as well. A path that ends its line or meets other punctuation, such as a sentence's closing
// dot, and a quoted path, cleaned whole, are not ambiguous. A Unix name may also hold a colon, a question mark,
// a bar, a star, a quote or an angle bracket, which end the match, so a path running straight on into more text
// after one, as in /home/ann/notes:secret, has an unknown end as well; such marks closing a sentence do not.
const AFTER_PATH = /^(?:[,;]*[^\S\r\n]+(?:[^\s"'<>|*?\\/:,;.!?)\]}]|[.,;!?)\]}]+[^\s"'<>|*?\\/:,;.!?)\]}])|[.,;:!?)\]}"'`>\\/]*[^\s.,;:!?)\]}"'`>\\/])/;

// A genuine closing tag right after a path is markup that ends it, not more of its name.
const STAND_IN_AT = new RegExp(`^${STAND_IN}`);

export function ambiguousPathIn(text: string): boolean {
  const links = { open: false };
  const cleaned = angleLinks(quotedPaths(keptClosers(text).text), links);
  return links.open || openAngleLink(cleaned) ||
    UNQUOTED.some((at) => [...cleaned.matchAll(LOCAL_PATHS[at])].some((match) => {
      const after = cleaned.slice(match.index + match[0].length);
      return !STAND_IN_AT.test(after) && AFTER_PATH.test(after);
    }));
}

export const AMBIGUOUS_PATH = "names a local path without quotes whose end cannot be told apart from the words after it; quote the path or remove it";

// The folders a request must never name: this computer's home folder, the Packdeck library, the temporary folder
// and any other folder the caller names, such as an imported folder, then any other local path. A file's own text
// can mention them, so they are replaced in the finished text, which is then exactly what the person sees and copies.
// A quoted path goes first, whole, then a file URL; a known folder goes with every name under it, which is as
// private as the folder.
export function withoutLocalPaths(text: string, home: string, others: string[] = []): string {
  const real = (folder: string) => { try { return fs.realpathSync.native(folder); } catch { return folder; } };
  const folders = [...new Set([path.resolve(home), os.homedir(), os.tmpdir(), ...others.map((folder) => path.resolve(folder))].flatMap((folder) => [folder, real(folder)]))]
    .filter((folder) => folder.length > 3)
    .sort((left, right) => right.length - left.length);
  const known = folders.map((folder) => {
    const parts = folder.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    // Any run of backslashes or one slash between the folder's parts: a file may already escape a Windows path,
    // and writing it as JSON doubles every backslash again. Only the whole folder name is replaced, so
    // C:\Users\Ann leaves C:\Users\Anna and C:\Users\Ann.old alone, while a sentence may end after it.
    const pattern = `${parts.join("(?:\\\\+|/)")}(?![\\w-]|\\.[\\w-])(?:${SEP}(?:${INNER}${SEP})*(?:${LAST})?)?`;
    return new RegExp(pattern, process.platform === "win32" ? "gi" : "g");
  });
  const { text: kept, restore } = keptClosers(text);
  let result = angleLinks(quotedPaths(kept)).replace(LOCAL_PATHS[FILE_URL], "<local path>");
  for (const folder of known) result = result.replace(folder, "~");
  return restore(LOCAL_PATHS.slice(FILE_URL + 1).reduce((cleaned, pattern) => cleaned.replace(pattern, "<local path>"), result));
}

// A fix request shows a skill file with its local paths cleaned, as finishRequest cleans the whole text, and the
// reply hands the file back. Cleaning never crosses a line, so the shown file has the original's lines in order. A
// reply line gets the file's own line back only when the match is certain: it reads exactly as one cleaned line, no
// other line of the shown file reads the same, such as a line that was written as <local path> to begin with, and
// no other reply line reads the same. Any other line stays as the reply wrote it, so a restore never fills a
// placeholder the file holds as text or writes one private line twice. A reply that hands the whole file back
// exactly as shown is certain at once: the file keeps its own text, however many of its lines read the same.
export function restoreCleanedLines(original: string, reply: string, home: string, folders: string[] = []): string {
  const rendered = withoutLocalPaths(original, home, folders);
  if (reply === rendered) return original;
  const lines = original.split("\n");
  const shown = rendered.split("\n");
  if (shown.length !== lines.length) return reply;
  const replyLines = reply.split("\n");
  const index = (list: string[]) => {
    const found = new Map<string, { at: number; count: number }>();
    list.forEach((line, at) => { const seen = found.get(line); found.set(line, { at: seen?.at ?? at, count: (seen?.count ?? 0) + 1 }); });
    return found;
  };
  const shownAt = index(shown);
  const replyCount = index(replyLines);
  return replyLines.map((line) => {
    const match = shownAt.get(line);
    if (!match || match.count !== 1 || replyCount.get(line)!.count !== 1) return line;
    return lines[match.at];
  }).join("\n");
}

// A file path is shown on one line, so a line feed or tab in a file name is written as an escape too: otherwise a
// name could add lines to a list of paths.
export function pathLabel(relative: string): string {
  return visible(relative).replace(/[\n\t]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// A file's path as a request or a refusal may show it: a credential in it masked, local paths in it cleaned, and
// the whole path hidden when a local path in it cannot be told apart from the rest.
export function safePathLabel(home: string, relative: string, folders: string[] = []): string {
  const masked = maskedPath(relative);
  return ambiguousPathIn(masked) ? "[hidden]" : pathLabel(withoutLocalPaths(masked, home, folders));
}

// Values a prompt receives as JSON text.
const JSON_VALUES = new Set(["findings", "files", "compatibility"]);

export function finishRequest(
  home: string,
  id: string,
  kind: DraftRequest["kind"],
  promptId: PromptId,
  values: Record<string, string>,
  shared: SharedFile[],
  omitted: Omitted[],
  reply: string,
  folders: string[] = [],
): DraftRequest {
  const strings = (value: unknown): string[] => typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(strings)
    : value && typeof value === "object" ? Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)])
    : [];
  const raw = Object.entries(values).flatMap(([key, value]) => (JSON_VALUES.has(key) ? strings(JSON.parse(value)) : [value]));
  if (raw.some(ambiguousPathIn)) throw new PackdeckError(`the request ${AMBIGUOUS_PATH}`);
  const local = (value: string) => withoutLocalPaths(value, home, folders);
  // Paths are cleaned in each value before it is placed, and in each string of a JSON value before it is written
  // as JSON: in JSON text a line break is \n, which a Windows path pattern would read as one more folder.
  const leaves = (value: unknown): unknown => typeof value === "string" ? local(value)
    : Array.isArray(value) ? value.map(leaves)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [local(key), leaves(item)]))
    : value;
  // In JSON text a data fence's words can only sit inside a string, where   is the same space once read: the
  // fence is broken without changing the files a fix reply hands back.
  const json = (value: string) => JSON.stringify(leaves(JSON.parse(value)), null, 2).replace(/\b(BEGIN|END) DATA\b/g, "$1\\u0020DATA");
  const placed = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, JSON_VALUES.has(key) ? json(value) : local(value)]));
  const rendered = renderPrompt(promptId, placed, pluginEffects(home).prompts);
  const clean = (value: string) => safePathLabel(home, value, folders);
  const text = visible(rendered.text);
  // The parts are screened one by one; this holds the whole finished text to the same rule, so a credential that
  // reached it some other way, such as in a skill name, stops the request instead of going out.
  assertNoCredential(text, "the request");
  return {
    id,
    kind,
    prompt: { ...rendered, text },
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    bytes: Buffer.byteLength(text, "utf8"),
    shared: shared.map((file) => ({ path: clean(file.path), bytes: Buffer.byteLength(file.text, "utf8") })),
    omitted: omitted.map((item) => ({ path: clean(item.path), reason: item.reason })),
    reply,
  };
}
