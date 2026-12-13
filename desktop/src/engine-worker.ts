import { packagedWorker } from "../../src/code-contracts.ts";
import { engineFromEnv } from "../../src/engine.ts";
import { createPanelRequests } from "../../src/panel-requests.ts";
import { canSkipPath, type EngineRequest } from "./requests.ts";

type Handlers = Record<string, (input: unknown) => unknown>;

// Its first argument is the folder of the worker that runs approved code.
// The engine runs git and agent commands synchronously, so it lives in this
// separate process to keep the window responsive.
// A setting the engine refuses, such as a bad PACKDECK_COMMAND_TIMEOUT_MS, is answered to every request
// rather than stopping this process, so the panel shows the reason.
// Whether a program AI work started may still run goes to the main process as it changes, since this process cannot
// answer once it has stopped: { programs }, beside the answers, which carry an id.
export function createWorker(env: NodeJS.ProcessEnv, pathReady: boolean, build: () => Handlers) {
  function open() {
    try {
      return { handlers: build() };
    } catch (error) {
      return { error };
    }
  }

  let engine = open();
  function handle(message: EngineRequest) {
    if ("path" in message) {
      if (pathReady) return;
      if (message.path === undefined) delete env.PATH;
      else env.PATH = message.path;
      // Command runners copy the environment. Rebuild synchronously before the next message on this port.
      engine = open();
      pathReady = true;
      return;
    }
    const { name, input } = message;
    if (!pathReady && !canSkipPath(name)) throw new Error("The Packdeck engine is waiting for PATH.");
    if ("error" in engine) throw engine.error;
    if (!Object.hasOwn(engine.handlers, name)) throw new Error(`Unknown Packdeck request: ${name}`);
    return engine.handlers[name](input);
  }
  // Recovery's notes ride beside the answer of the request that ran it; they are never part of its data.
  handle.notes = async (name: string): Promise<string[]> =>
    name === "packdeck.recoveryNotes" || "error" in engine ? [] : ((await engine.handlers["packdeck.recoveryNotes"]?.(undefined)) as string[] | undefined) ?? [];
  return handle;
}

const port = process.parentPort;
if (port) {
  const handle = createWorker(process.env, process.argv.includes("--path-ready"), () =>
    createPanelRequests(engineFromEnv(process.env, undefined, packagedWorker(process.argv[2])), { programs: (running) => port.postMessage({ programs: running }) }) as unknown as Handlers,
  );
  // A Send or sign-in answers later, so requests are awaited; others keep arriving meanwhile, such as a cancel.
  port.on("message", async ({ data }: { data: EngineRequest }) => {
    if ("path" in data) return handle(data);
    const { id, name } = data;
    try {
      const value = await handle(data);
      const notes = await handle.notes(name);
      port.postMessage({ id, ok: true, value, ...(notes.length > 0 ? { notes } : {}) });
    } catch (error) {
      // A refusal the recovery made while this request ran is still told, beside the error that ended it.
      let notes: string[] = [];
      try {
        notes = await handle.notes(name);
      } catch { /* the error below is what the panel needs */ }
      port.postMessage({ id, ok: false, message: error instanceof Error ? error.message : String(error), ...(notes.length > 0 ? { notes } : {}) });
    }
  });
}
