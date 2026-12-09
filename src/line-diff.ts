// A line diff laid out for a side-by-side view: each row has the line on the left (before), the line on the right
// (after), or both when they are the same. Longest common subsequence, so a moved block shows as removed and added.
export type DiffRow = { kind: "same" | "removed" | "added"; left?: { n: number; text: string }; right?: { n: number; text: string } };

// The table of a longest common subsequence takes lines squared in memory, so a file past this many lines on either
// side is reported as too large for a diff rather than read.
export const DIFF_MAX_LINES = 3000;

function lines(text: string): string[] {
  if (text === "") return [];
  const parts = text.split(/\r\n|\n/);
  // A final line break ends the last line; it does not start another.
  if (parts.at(-1) === "") parts.pop();
  return parts;
}

export function lineDiff(before: string, after: string): DiffRow[] | null {
  const a = lines(before);
  const b = lines(after);
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES) return null;
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      rows.push({ kind: "same", left: { n: i + 1, text: a[i] }, right: { n: j + 1, text: b[j] } });
      i++; j++;
    } else if (j >= b.length || (i < a.length && table[(i + 1) * width + j] >= table[i * width + j + 1])) {
      rows.push({ kind: "removed", left: { n: i + 1, text: a[i] } });
      i++;
    } else {
      rows.push({ kind: "added", right: { n: j + 1, text: b[j] } });
      j++;
    }
  }
  return rows;
}
