export function clampZoom(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(1.5, Math.max(0.75, value)) * 100) / 100;
}

export type ZoomAction = "in" | "out" | "reset";

export function nextZoom(current: number, action: ZoomAction): number {
  if (action === "reset") return 1;
  const next = action === "in"
    ? Math.ceil((current + 1e-9) * 10) / 10
    : Math.floor((current - 1e-9) * 10) / 10;
  return clampZoom(next);
}

// Electron's zoom roles change the page scale independently of the panel and saved preference.
export function viewItems(zoom: (action: ZoomAction) => void) {
  return [
    { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => zoom("reset") },
    { label: "Zoom In", accelerator: "CmdOrCtrl+Plus", click: () => zoom("in") },
    { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => zoom("out") },
    { type: "separator" as const },
    { role: "togglefullscreen" as const },
  ];
}
