import fs from "node:fs";
import path from "node:path";

// Choices of this window on this computer, kept beside Electron's own profile rather than in the shared library.
export interface UiPrefs {
  zoomFactor?: unknown;
  keepInTray?: unknown;
}

export function readUiPrefs(file: string): UiPrefs {
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

// Keeps every other choice in the file. Throws when the file cannot be written.
export function writeUiPref(file: string, change: UiPrefs): void {
  const next = { ...readUiPrefs(file), ...change };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(temporary, file);
}
