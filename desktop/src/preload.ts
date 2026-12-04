import { contextBridge, ipcRenderer } from "electron";

type Answer = { ok: true; value: unknown } | { ok: false; message: string };

// The panel is the same page Orca loads, so it gets the same request call Orca gives it.
// The answer carries the engine's own message; a rejected invoke would prefix Electron's wording.
contextBridge.exposeInMainWorld("orca", {
  plugin: {
    async request(name: string, input?: unknown): Promise<unknown> {
      const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
      if (!answer.ok) throw new Error(answer.message);
      return answer.value;
    },
  },
});
