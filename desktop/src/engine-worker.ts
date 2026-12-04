import { createPanelRequests } from "../../src/panel-requests.ts";

type Requests = ReturnType<typeof createPanelRequests>;
type Message = { id: number; name: string; input: unknown };

// The engine runs git and agent commands synchronously, so it lives in this
// separate process, as Orca's trusted worker does, to keep the window responsive.
const requests: Requests = createPanelRequests();
const handlers = requests as unknown as Record<string, (input: unknown) => unknown>;

process.parentPort.on("message", ({ data }: { data: Message }) => {
  const { id, name, input } = data;
  try {
    if (!Object.hasOwn(handlers, name)) throw new Error(`Unknown Packdeck request: ${name}`);
    process.parentPort.postMessage({ id, ok: true, value: handlers[name](input) });
  } catch (error) {
    process.parentPort.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
});
