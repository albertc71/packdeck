// A line diff laid out for a side-by-side view: each row has the line on the left (before), the line on the right
// (after), or both when their text is the same; their endings can still differ. Longest common subsequence, so a moved
// block shows as removed and added.
// end is set only for a line that does not close with a plain line feed, so a changed line ending can be shown.
export type DiffLine = { n: number; text: string; end?: "CRLF" | "CR" | "no line break" };
export type DiffRow = { kind: "same" | "removed" | "added"; left?: DiffLine; right?: DiffLine };

// The table of a longest common subsequence takes lines squared in memory, so a file past this many lines on either
// side is not lined up; whoever shows it shows both texts whole instead.
export const DIFF_MAX_LINES = 3000;

// Characters a screen or terminal would hide or act on rather than show; tab and line feed are not among them.
export const INVISIBLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|\uDB40[\uDC00-\uDC7F]/g;

// Each line with its ending. A lone carriage return ends a line too, so no line holds more than one ending to mark. A
// final line break ends the last line; it does not start another.
export const splitLines = (text: string): string[] => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];

// The checks end a line at a line feed, and a comparison at a lone carriage return too: each mark goes to every
// comparison line of the line it was found on.
export function comparisonFlags<Flag extends { line: number }>(text: string, flags: Flag[]): Flag[] {
  if (!flags.length) return flags;
  const rows: number[][] = [[]];
  splitLines(text).forEach((line, at) => {
    rows[rows.length - 1].push(at + 1);
    if (line.endsWith("\n")) rows.push([]);
  });
  return flags.flatMap((flag) => (rows[flag.line - 1] ?? []).map((line) => ({ ...flag, line })));
}

function lines(text: string): Array<Omit<DiffLine, "n">> {
  return splitLines(text).map((raw) => {
    const end = raw.endsWith("\r\n") ? "CRLF" : raw.endsWith("\r") ? "CR" : raw.endsWith("\n") ? undefined : "no line break";
    return { text: raw.replace(/[\r\n]+$/, ""), ...(end ? { end } : {}) };
  });
}

export function lineDiff(before: string, after: string): DiffRow[] | null {
  const a = lines(before);
  const b = lines(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return null;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i].text === b[j].text ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i].text === b[j].text) {
      rows.push({ kind: "same", left: { n: i + 1, ...a[i] }, right: { n: j + 1, ...b[j] } });
      i++; j++;
    } else if (j >= b.length || (i < a.length && table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      rows.push({ kind: "removed", left: { n: i + 1, ...a[i] } });
      i++;
    } else {
      rows.push({ kind: "added", right: { n: j + 1, ...b[j] } });
      j++;
    }
  }
  return rows;
}
