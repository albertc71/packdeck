import { contextBridge, ipcRenderer } from "electron";
import { STORE_PACKAGE_ARGUMENT } from "./store-argument.ts";
import { TRAY_COMMAND_CHANNEL, TRAY_KEEP_GET_CHANNEL, TRAY_KEEP_SET_CHANNEL, TRAY_TAKE_PENDING_CHANNEL } from "./tray-channels.ts";

type Answer = { ok: true; value: unknown; notes?: string[] } | { ok: false; message: string; notes?: string[]; detail?: unknown };

// What the engine said beside answers, until the panel takes it after the action that asked.
// What the engine said beside the answers of foreground requests, until the panel takes it after the action that asked. A
// request the panel makes in the background asks for its notes with its own answer and never touches this queue.
const said: string[] = [];
contextBridge.exposeInMainWorld("packdeckNotes", (): string[] => said.splice(0));

// The answer carries the engine's own message; a rejected invoke would prefix Electron's wording.
contextBridge.exposeInMainWorld("packdeckRequest", async (name: string, input?: unknown): Promise<unknown> => {
  const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
  said.push(...(answer.notes ?? []));
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
});

// Plain outcome across Electron's context bridge, which strips custom Error fields (such as Restore's leftover detail).
contextBridge.exposeInMainWorld("packdeckRequestOutcome", async (name: string, input?: unknown): Promise<{ ok: true; value: unknown } | { ok: false; message: string; detail?: unknown }> => {
  const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
  said.push(...(answer.notes ?? []));
  if (!answer.ok) return answer.detail === undefined ? { ok: false, message: answer.message } : { ok: false, message: answer.message, detail: answer.detail };
  return { ok: true, value: answer.value };
});

// The notes arrive with the answer of this one call, ok or refused, so no other request can take or lose them.
contextBridge.exposeInMainWorld("packdeckRequestWithNotes", async (name: string, input?: unknown): Promise<{ ok: boolean; value?: unknown; message?: string; notes: string[] }> => {
  const answer: Answer = await ipcRenderer.invoke("packdeck:request", name, input);
  return answer.ok ? { ok: true, value: answer.value, notes: answer.notes ?? [] } : { ok: false, message: answer.message, notes: answer.notes ?? [] };
});

// As text, because the bridge would copy a large library value by value.
contextBridge.exposeInMainWorld("packdeckLastLibrary", (): Promise<string | null> => ipcRenderer.invoke("packdeck:last-library"));

contextBridge.exposeInMainWorld("packdeckPickDirectory", (defaultPath?: string): Promise<string | null> =>
  ipcRenderer.invoke("packdeck:pick-directory", defaultPath),
);

const invokeAnswer = async (channel: string, input?: unknown): Promise<unknown> => {
  const answer: Answer = await ipcRenderer.invoke(channel, input);
  if (!answer.ok) throw new Error(answer.message);
  return answer.value;
};

// The Store package brings the packdeck command itself, so it offers no command setup.
if (!process.argv.includes(STORE_PACKAGE_ARGUMENT)) {
  contextBridge.exposeInMainWorld("packdeckCliShim", {
    status: (): Promise<unknown> => invokeAnswer("packdeck:cli-shim-status"),
    install: (): Promise<unknown> => invokeAnswer("packdeck:cli-shim-install"),
    remove: (): Promise<unknown> => invokeAnswer("packdeck:cli-shim-remove"),
  });
}

contextBridge.exposeInMainWorld("packdeckZoom", {
  get: (): Promise<number> => ipcRenderer.invoke("packdeck:zoom-get"),
  set: (action: "in" | "out" | "reset"): Promise<number> => ipcRenderer.invoke("packdeck:zoom-set", action),
  onChange: (listener: (factor: number) => void): (() => void) => {
    const handler = (_event: unknown, factor: number) => listener(factor);
    ipcRenderer.on("packdeck:zoom-changed", handler);
    return () => ipcRenderer.removeListener("packdeck:zoom-changed", handler);
  },
});

contextBridge.exposeInMainWorld("packdeckTray", {
  onCommand: (listener: (command: unknown) => void): (() => void) => {
    const handler = (_event: unknown, command: unknown) => listener(command);
    ipcRenderer.on(TRAY_COMMAND_CHANNEL, handler);
    return () => ipcRenderer.removeListener(TRAY_COMMAND_CHANNEL, handler);
  },
  takePending: (): Promise<unknown[]> => ipcRenderer.invoke(TRAY_TAKE_PENDING_CHANNEL),
  keep: (): Promise<unknown> => invokeAnswer(TRAY_KEEP_GET_CHANNEL),
  setKeep: (on: boolean): Promise<unknown> => invokeAnswer(TRAY_KEEP_SET_CHANNEL, on),
});

contextBridge.exposeInMainWorld("packdeckWatch", {
  onChange: (listener: (event: { paths: string[]; at: number; limited?: boolean; warning?: string }) => void): (() => void) => {
    const handler = (_event: unknown, payload: { paths: string[]; at: number; limited?: boolean; warning?: string }) => listener(payload);
    ipcRenderer.on("packdeck:fs-changed", handler);
    return () => ipcRenderer.removeListener("packdeck:fs-changed", handler);
  },
});
// This isolated world sees real input before page handlers. A call through
// packdeckRequest, a programmatic click or a pasted value supplies no gesture.
let typed = "";
let field: HTMLInputElement | undefined;
let gesture: HTMLButtonElement | undefined;
window.addEventListener("keydown", event => {
  const input = event.target;
  if (!event.isTrusted || !(input instanceof HTMLInputElement) || input.id !== "local-view-answer") return;
  if (field !== input || typed !== input.value) typed = "";
  field = input;
  if (event.key.length !== 1 && event.key !== "Backspace" && event.key !== "Delete") return;
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.repeat) typed = "";
  else if (event.key === "Backspace") typed = typed.slice(0, -1);
  else typed = /^[yes]$/.test(event.key) ? (typed + event.key).slice(0, 4) : "";
}, true);
window.addEventListener("input", event => {
  if (event.target === field && !["insertText", "deleteContentBackward"].includes((event as InputEvent).inputType)) typed = "";
}, true);
window.addEventListener("click", event => {
  if (!event.isTrusted || !(event.target instanceof Element)) return;
  gesture = event.target.closest<HTMLButtonElement>("button[data-local-view]") ?? undefined;
  setTimeout(() => { gesture = undefined; }, 0);
}, true);
contextBridge.exposeInMainWorld("packdeckViewSupported", process.platform === "linux" && process.arch === "x64");
contextBridge.exposeInMainWorld("packdeckLocalView", async (action: string, value = "") => {
  if (action !== "list" && action !== "close") {
    const button = gesture;
    gesture = undefined;
    if (!button || button.dataset.localView !== action || button.disabled) throw Error("Use the button in Plugins");
    if (action === "apply" && (!field?.isConnected || typed !== "yes" || field.value !== typed || field.dataset.package !== value)) {
      throw Error("Open Review again and type yes on your keyboard");
    }
  }
  if (action !== "list") { typed = ""; field = undefined; }
  const reply: { value?: unknown; error?: string; notes?: string[] } = await ipcRenderer.invoke("packdeck:local-view", action, value);
  const notes = reply.notes ?? [];
  // Only an Error's message crosses the bridge, so a refusal carries its notes in it.
  if (reply.error) throw Error([reply.error, ...notes].join("\n"));
  return { value: reply.value, notes };
});
