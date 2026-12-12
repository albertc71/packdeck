import assert from "node:assert/strict";

// The process number a dead lock holder's record names, which must name no process while a test runs. The number
// of a process that just ended will not do: a busy Windows PC can hand it to a new process, and a spawn that fails
// under load returns 0. Either reads as a live holder and prevents recovery of the lock. Linux and
// macOS give out no number this large, and Windows takes its numbers from a table of live processes and threads
// that never grows this far.
export function deadHolder(): number {
  const pid = 2 ** 30;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  return pid;
}
