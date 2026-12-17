import { spawnSync } from 'node:child_process';

// The controller ends the whole check when its round is over, and whatever the check has not printed by then is lost.
// Every stage therefore stops this long before the round ends, leaving the check time to name the stage that ran out.
const RESERVE_MS = 2 * 60 * 1000;
const STAGE_MS = 30 * 60 * 1000;
// A controller from before the round length was passed on ends a Linux round after 5,400 seconds.
const LEGACY_SECONDS = '5400';

export function roundDeadline(seconds = LEGACY_SECONDS, start = Date.now()) {
  if (!/^[1-9][0-9]{0,5}$/.test(seconds)) throw Error('The round length must be whole seconds');
  return start + Number(seconds) * 1000 - RESERVE_MS;
}

// Root with one worker in a Windows guest needs longer than any fixed share of a round, so it may use all that is left.
export function stageLimit(label, deadline, now = Date.now()) {
  const left = Math.floor(deadline - now);
  if (left < 1) return 0;
  return label === 'root' ? left : Math.min(STAGE_MS, left);
}

// A spawnSync timeout of 0 means no limit, so a stage with no time left never starts.
export function runStage(label, file, args, options, deadline) {
  const timeout = stageLimit(label, deadline);
  if (!timeout) return { status: null, signal: null, stdout: '', stderr: '', timedOut: true };
  const result = spawnSync(file, args, { ...options, timeout });
  return { ...result, timedOut: result.error?.code === 'ETIMEDOUT' };
}
