import { contextBridge, ipcRenderer } from "electron";

type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The answer carries the engine's own message; a rejected invoke would prefix Electron's wording.
contextBridge.exposeInMainWorld("packdeckRequest", async (name: string, input?: unknown): Promise<unknown> => {
  const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
});

contextBridge.exposeInMainWorld("packdeckZoom", {
  get: (): Promise<number> => ipcRenderer.invoke("packdeck:zoom-get"),
  set: (action: "in" | "out" | "reset" | number): Promise<number> => ipcRenderer.invoke("packdeck:zoom-set", action),
  onChange: (listener: (factor: number) => void): (() => void) => {
    const handler = (_event: unknown, factor: number) => listener(factor);
    ipcRenderer.on("packdeck:zoom-changed", handler);
    return () => ipcRenderer.removeListener("packdeck:zoom-changed", handler);
  },
});
