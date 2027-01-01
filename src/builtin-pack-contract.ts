// Browser-safe constants and types for built-in packs shared between the engine and desktop panel.
export const PACKDECK_TOOLS_ID = "builtin:packdeck-tools";

export interface BuiltinPackStatus {
  id: string;
  state: "not-installed" | "installed" | "update-available" | "files-missing" | "problem";
  installedVersion: string | null;
  shippedVersion: string;
  skills: string[];
  message?: string;
}
