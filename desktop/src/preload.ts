import { contextBridge, ipcRenderer } from "electron";

type Answer = { ok: true; value: unknown; notes?: string[] } | { ok: false; message: string; notes?: string[] };

// What the engine said beside answers, until the panel takes it after the action that asked.
const said: string[] = [];
contextBridge.exposeInMainWorld("packdeckNotes", (): string[] => said.splice(0));

// The answer carries the engine's own message; a rejected invoke would prefix Electron's wording.
contextBridge.exposeInMainWorld("packdeckRequest", async (name: string, input?: unknown): Promise<unknown> => {
  const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
  said.push(...(answer.notes ?? []));
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
});

contextBridge.exposeInMainWorld("packdeckZoom", {
  get: (): Promise<number> => ipcRenderer.invoke("packdeck:zoom-get"),
  set: (action: "in" | "out" | "reset"): Promise<number> => ipcRenderer.invoke("packdeck:zoom-set", action),
  onChange: (listener: (factor: number) => void): (() => void) => {
    const handler = (_event: unknown, factor: number) => listener(factor);
    ipcRenderer.on("packdeck:zoom-changed", handler);
    return () => ipcRenderer.removeListener("packdeck:zoom-changed", handler);
  },
});
