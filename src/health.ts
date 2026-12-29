import path from "node:path";
import { computeBlindSpots, type ClippedDescription, type SkippedSkillFolder } from "./blind-spots.ts";
import { runDoctor, shown, type DoctorReport } from "./doctor.ts";
import type { Homes } from "./types.ts";

export interface HealthReport extends DoctorReport {
  skippedFolders: SkippedSkillFolder[];
  clippedDescriptions: ClippedDescription[];
  // Every file and folder either check could not read: path is where it is, file is how a person is shown it.
  unread: Array<{ file: string; path: string }>;
}

// The doctor's report with the blind spots a person can act on, read once for every screen that shows either.
// A warning's own words stay out: an error text can quote the settings file it came from, and so a credential in it.
export function computeHealth(homes: Homes, home: string, options: { folders?: boolean } = {}): HealthReport {
  const report = runDoctor(homes, options);
  const { skippedFolders, clippedDescriptions, warnings } = computeBlindSpots(homes, home);
  const unread = new Set([
    ...report.findings.flatMap(({ kind, file }) => (kind === "unreadable" && file ? [file] : [])),
    // A library warning names a file of Packdeck's own: its record of switches, whose damage the snapshot carries as
    // switchesError, or a profile's published commands, whose descriptions Packdeck never writes past an agent's cap.
    ...warnings.flatMap((warning) => (warning.path && warning.scope !== "library" ? [shown(homes, warning.path)] : [])),
  ]);
  return {
    ...report,
    skippedFolders: skippedFolders.map((item) => ({ ...item, folder: shown(homes, item.folder) })),
    clippedDescriptions,
    unread: [...unread].map((file) => ({ file, path: homes.userHome && file.startsWith("~/") ? path.join(homes.userHome, file.slice(2)) : file })),
  };
}
