// Compares the readings of two versions taken in turns, and lays them out as a table.

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

// Fewer rounds than this can never reach a clear answer: five that all agree still happen by chance 1 time in 16.
export const FEWEST_ROUNDS = 6;

// How often chance alone would make this many of the rounds agree, or more, if the versions were equal (a sign test).
// It asks only which version was ahead in each round, so one stalled launch on a busy computer cannot decide the answer.
function chance(agreeing, rounds) {
  let ways = 0;
  let choose = 1;
  for (let k = rounds; k >= agreeing; k--) {
    ways += choose;
    choose = (choose * k) / (rounds - k + 1);
  }
  return Math.min(1, (2 * ways) / 2 ** rounds);
}

// before and after hold one reading per round, in round order: each is compared with the one taken beside it.
export function compare(before, after) {
  const differences = after.map((value, round) => value - before[round]);
  const lower = differences.filter((value) => value < 0).length;
  const higher = differences.filter((value) => value > 0).length;
  const change = median(after) - median(before);
  const ahead = lower > higher ? "lower" : "higher";
  // The medians shown beside the answer must point the same way as the rounds do.
  const clear = chance(Math.max(lower, higher), lower + higher) <= 0.05 && Math.sign(change) === (ahead === "lower" ? -1 : 1);
  return { before: median(before), after: median(after), change, verdict: lower + higher === 0 ? "same" : clear ? ahead : "no clear difference" };
}

const time = (value) => `${Math.round(value)} ms`;
const size = (value) => (Math.abs(value) < 10_000 ? `${Math.round(value)} B` : `${(value / 1000).toFixed(1)} kB`);
export const measures = [
  { key: "firstPaint", label: "Start, first paint", show: time },
  { key: "shown", label: "Start, library shown", show: time },
  { key: "start", label: "Start, ready to use", show: time },
  { key: "startSent", label: "Data sent at start", show: size },
  { key: "switch", label: "Switch one skill", show: time },
  { key: "switchSent", label: "Data sent per switch", show: size },
  { key: "memory", label: "Memory, all processes", show: (value) => `${(value / 1024).toFixed(1)} MB` },
];

// rounds holds { before, after }, each with a number per measure.
export function compareRounds(rounds) {
  return measures.map(({ key, label, show }) => ({ key, label, show, ...compare(rounds.map((round) => round.before[key]), rounds.map((round) => round.after[key])) }));
}

export function table(rows) {
  const cells = rows.map(({ label, show, before, after, change, verdict }) => {
    const percent = before && change ? ` (${change > 0 ? "+" : ""}${((change / before) * 100).toFixed(1)}%)` : "";
    return [label, show(before), show(after), `${change > 0 ? "+" : ""}${show(change)}${percent}`, verdict];
  });
  const all = [["", "before", "after", "change", "after is"], ...cells];
  const widths = all[0].map((_, column) => Math.max(...all.map((row) => row[column].length)));
  return all.map((row) => row.map((cell, column) => (column === 0 || column === 4 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join("  ").trimEnd()).join("\n");
}
