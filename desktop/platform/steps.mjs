// Every step a journey can name, in the order it first reaches them; first and second are the app's two starts.
// platform/output.py holds the same list: a hosted round takes its public words from the base revision, never from here.
export const STEPS = `boundary files link
first-start first-panel first-profile first-palette first-switch first-confirm first-turned-on first-saved
first-close first-exit first-cleanup
later-edit
second-start second-panel second-profile second-kept second-restore second-turned-off second-saved
second-close second-exit second-cleanup
results`.split(/\s+/);

// Mark a step before its work, so the last mark a failed journey printed is the step that stopped it.
export function step(name) {
  if (!STEPS.includes(name)) throw Error('Unknown journey step');
  console.log(`STEP ${name}`);
}

// A last mark that is not exactly a known step names nothing: the step marked before it had already ended.
export function stoppedStep(output) {
  const last = (output || '').split(/\r\n?|\n/).findLast(line => line.startsWith('STEP '))?.slice(5);
  return STEPS.find(name => name === last);
}
