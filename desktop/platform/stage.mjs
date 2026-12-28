import { spawnSync } from 'node:child_process';

// The controller ends the whole check when its round is over, and whatever the check has not printed by then is lost.
// The check counts its round from its own start, which comes after the controller's, and a stopped command can take a
// while to exit, so this reserve leaves the check time to name the stage that ran out but promises no exact margin.
const RESERVE_MS = 2 * 60 * 1000;
const STAGE_MS = 30 * 60 * 1000;
// A controller from before the round length was passed on ends a Linux round after 5,400 seconds.
const LEGACY_SECONDS = '5400';

// The Windows controller reads at most 64 MiB of the check's error stream. At its longest this many characters of each
// stream, marked, stay below that.
const KEPT = 4 * 1024 * 1024;

export function roundDeadline(seconds = LEGACY_SECONDS, start = Date.now()) {
  if (!/^[1-9][0-9]{0,5}$/.test(seconds)) throw Error('The round length must be whole seconds');
  return start + Number(seconds) * 1000 - RESERVE_MS;
}

// Root with one worker in a Windows guest needs longer than any fixed share of a round, so there it may use all that is
// left. Every other stage, and root anywhere else, keeps 30 minutes, so a hang there fails as soon as it always did.
export function stageCap(label, platform, concurrency) {
  return label === 'root' && platform === 'win32' && concurrency === '1' ? Infinity : STAGE_MS;
}

export function stageLimit(cap, deadline, now = Date.now()) {
  const left = Math.floor(deadline - now);
  return left < 1 ? 0 : Math.min(cap, left);
}

// A spawnSync timeout of 0 means no limit, so a stage with no time left never starts. A child that handles the stop
// signal can still exit 0, but a stage that ran out of time never passes.
export function runStage(cap, file, args, options, deadline) {
  const timeout = stageLimit(cap, deadline);
  if (!timeout) return { status: null, signal: null, stdout: '', stderr: '', timedOut: true, failed: true };
  const result = spawnSync(file, args, { ...options, timeout });
  const timedOut = result.error?.code === 'ETIMEDOUT';
  return { ...result, timedOut, failed: timedOut || result.status !== 0 };
}

export function parseRootShard(value) {
  if (value === undefined) return null;
  const match = typeof value === 'string' && /^([1-9][0-9]{0,2})\/([1-9][0-9]{0,2})$/.exec(value);
  if (!match) throw Error('Root shard must be index/total with whole numbers from 1 to 999');
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (index > total) throw Error('Root shard index must not exceed total');
  return { index, total, raw: value };
}

// The controller moves these lines to a private file. It also ends a line at a bare carriage return, so mark what follows
// one too, or a kept line could read as one of the ROOT records that name failed tests.
export function failedOutput(label, { stdout, stderr }) {
  return Object.entries({ stdout, stderr })
    .flatMap(([stream, text]) => [`--- ${label} ${stream}`, ...(text || '').slice(-KEPT).split(/\r\n?|\n/)])
    .map(line => `OUT ${line}\n`).join('');
}
