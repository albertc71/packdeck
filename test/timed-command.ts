import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { commandRunner } from "../src/engine.ts";
import type { Homes } from "../src/types.ts";

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// Observe the writer as soon as the synchronous runner returns. Waiting for the test
// thread to poll its messages would give a surviving writer time to exit.
function run(env: NodeJS.ProcessEnv, homes: Homes, settings: string) {
  const result = commandRunner(env, homes).run("codex", ["plugin", "add", "pd-daily@packdeck"]);
  const writerAlive = alive(Number(fs.readFileSync(`${settings}.started`, "utf8")));
  return { ...result, writerAlive, settingsWritten: fs.existsSync(settings) };
}

if (!isMainThread) parentPort!.postMessage(run(workerData.env, workerData.homes, workerData.settings));

// Each real deadline blocks commandRunner synchronously. Keep it off this event loop so that
// the other commands can be interrupted while it waits, without shortening any deadline.
export async function timedCommand(env: NodeJS.ProcessEnv, homes: Homes, settings: string) {
  if (process.platform === "win32") return run(env, homes, settings);
  const worker = new Worker(new URL(import.meta.url), { workerData: { env, homes, settings } });
  let result: ReturnType<typeof run> | undefined;
  worker.once("message", (message) => { result = message; });
  const [code] = await once(worker, "exit");
  assert.equal(code, 0);
  assert.ok(result, "the command runner returned");
  return result;
}
