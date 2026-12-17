// Stands in for the PowerShell that reads owners and access lists: it takes one line per request, its number and then
// its text in base64, and answers each in turn, as that program does, with one line per item and END, or with FAILED,
// each followed by the request's number. A request's words choose how it misbehaves. Its pid and every raw line it
// reads are recorded in STAND_IN_RECORD.
import fs from "node:fs";
import readline from "node:readline";

const record = process.env.STAND_IN_RECORD;
const note = (entry) => { if (record) fs.appendFileSync(record, `${JSON.stringify(entry)}\n`); };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
note({ pid: process.pid, args: process.argv.slice(2) });
let stuck = false;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  note({ pid: process.pid, line });
  // Stuck on one request, as PowerShell stuck on one read never answers it or reads the requests behind it. Output
  // already written still goes out, which blocking would hold back on Windows, where writes to a pipe wait for the loop.
  if (stuck) return;
  const [number, encoded] = line.split(" ");
  const request = Buffer.from(encoded, "base64").toString("utf8");
  if (request === "hang") return (stuck = true);
  // Outlives its stop for a moment, as a program not yet ended can, then writes an answer numbered for the next request.
  if (request === "late") {
    process.on("SIGTERM", () => setTimeout(() => process.stdout.write(`O:${process.pid}|stale\nEND ${Number(number) + 1}\n`, () => process.exit(0)), 300));
    return (stuck = true);
  }
  // Part of an answer, then an end, as a program that crashed while answering leaves it.
  if (request === "exit") return process.stdout.write(`O:${process.pid}|part of an answer\n`, () => process.exit(3));
  if (request === "fail") return process.stdout.write(`O:part of an answer\nFAILED ${number}\n`);
  if (request === "extra") return process.stdout.write(`END ${number}\nEND ${number}\n`);
  if (request === "wrong") return process.stdout.write(`O:${process.pid}|wrong\nEND ${Number(number) + 1}\n`);
  const answer = `${request.split("\n").map((item) => `O:${process.pid}|${item}`).join("\r\n")}\r\nEND ${number}\r\n`;
  if (request.startsWith("slow")) pause(request.startsWith("slower") ? 1_000 : 300);
  // In pieces, as a pipe may deliver it.
  for (let at = 0; at < answer.length; at += 7) process.stdout.write(answer.slice(at, at + 7));
});
