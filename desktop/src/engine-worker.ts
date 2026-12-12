import { createPanelRequests } from "../../src/panel-requests.ts";

type Message = { id: number; name: string; input: unknown };

// The engine runs git and agent commands synchronously, so it lives in this
// separate process to keep the window responsive.
// A setting the engine refuses, such as a bad PACKDECK_COMMAND_TIMEOUT_MS, is answered to every request
// rather than stopping this process, so the panel shows the reason.
// Whether a program AI work started may still run goes to the main process as it changes, since this process cannot
// answer once it has stopped: { programs }, beside the answers, which carry an id.
let handlers: Record<string, (input: unknown) => unknown> = {};
let refused: unknown;
try {
  handlers = createPanelRequests(undefined, { programs: (running) => process.parentPort.postMessage({ programs: running }) }) as unknown as Record<string, (input: unknown) => unknown>;
} catch (error) {
  refused = error;
}

// A Send or sign-in answers later, so requests are awaited; others keep arriving meanwhile, such as a cancel.
process.parentPort.on("message", async ({ data }: { data: Message }) => {
  const { id, name, input } = data;
  try {
    if (refused) throw refused;
    if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown Packdeck request: ${name}`);
    const value = await handlers[name](input);
    // Recovery's notes ride beside the answer of the request that ran it; they are never part of its data.
    const notes = name === "packdeck.recoveryNotes" ? [] : ((await handlers["packdeck.recoveryNotes"]?.(undefined)) as string[] | undefined) ?? [];
    process.parentPort.postMessage({ id, ok: true, value, ...(notes.length > 0 ? { notes } : {}) });
  } catch (error) {
    // A refusal the recovery made while this request ran is still told, beside the error that ended it.
    let notes: string[] = [];
    try {
      notes = name === "packdeck.recoveryNotes" ? [] : ((await handlers["packdeck.recoveryNotes"]?.(undefined)) as string[] | undefined) ?? [];
    } catch { /* the error below is what the panel needs */ }
    process.parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error), ...(notes.length > 0 ? { notes } : {}) });
  }
});
