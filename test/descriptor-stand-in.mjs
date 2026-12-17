// Stands in for the PowerShell that reads owners and access lists: it takes one base64 line per request and answers
// each in turn, as that program does, with one line per item and END, or with FAILED. A request's words choose how it
// misbehaves. Its pid and every raw line it reads are recorded in STAND_IN_RECORD.
import fs from "node:fs";
import readline from "node:readline";

const record = process.env.STAND_IN_RECORD;
const note = (entry) => { if (record) fs.appendFileSync(record, `${JSON.stringify(entry)}\n`); };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
note({ pid: process.pid, args: process.argv.slice(2) });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  note({ pid: process.pid, line });
  const request = Buffer.from(line, "base64").toString("utf8");
  // Blocks, as PowerShell stuck on one read never reads the requests behind it.
  if (request === "hang") pause(Infinity);
  if (request === "exit") process.exit(3);
  if (request === "fail") return process.stdout.write("O:part of an answer\nFAILED\n");
  if (request === "extra") return process.stdout.write("END\nEND\n");
  const answer = `${request.split("\n").map((item) => `O:${process.pid}|${item}`).join("\r\n")}\r\nEND\r\n`;
  if (request.startsWith("slow")) pause(300);
  // In pieces, as a pipe may deliver it.
  for (let at = 0; at < answer.length; at += 7) process.stdout.write(answer.slice(at, at + 7));
});
