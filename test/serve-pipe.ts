import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";

// Makes a pipe and returns how to put it in a file's place, or undefined on Windows, which has no such files. A process
// hands text to whoever opens the pipe: with no writer, code that opens it would never return, nor would the test. It
// waits before it opens the pipe again, since a reader gets to the end only while no writer has it open. With numbered,
// each read gets another text, so code that compares two reads sees a change.
export function servePipe(t: TestContext, root: string, text: string, numbered = false): ((file: string) => void) | undefined {
  if (process.platform === "win32") return undefined;
  const pipe = path.join(root, "pipe");
  execFileSync("mkfifo", [pipe]);
  const writer = spawn("sh", ["-c", 'trap "" PIPE; n=0; while :; do n=$((n + 1)); printf %s%s "$1" "${3:+$n}" > "$2"; sleep 0.1; done', "sh", text, pipe, numbered ? "numbered" : ""], { stdio: "ignore" });
  t.after(() => writer.kill("SIGKILL"));
  return (file) => fs.linkSync(pipe, file);
}
