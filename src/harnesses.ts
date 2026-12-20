import fs from "node:fs";
import path from "node:path";
import type { HarnessId, Homes } from "./types.ts";

import { HARNESSES, type HarnessSpec } from "./harness-registry.ts";
export { HARNESSES, type HarnessSpec } from "./harness-registry.ts";

// Harnesses that load skills from a root, in registry order.
export function readersOfRoot(rootId: string): HarnessId[] {
  return HARNESSES.filter((spec) => spec.reads.includes(rootId)).map((spec) => spec.id);
}

// Harnesses that can switch a skill of a root off through their own settings.
export function configReadersOfRoot(rootId: string): HarnessId[] {
  return HARNESSES.filter((spec) => spec.configRoots.includes(rootId)).map((spec) => spec.id);
}

// Roots more than one harness reads: a copy placed there loads once in each of them, so a second copy of the same
// skill anywhere those harnesses read would load twice.
function sharedRoots(specs: HarnessSpec[]): string[] {
  const counts = new Map<string, number>();
  for (const spec of specs) for (const root of spec.reads) counts.set(root, (counts.get(root) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([root]) => root);
}

export interface HarnessReport {
  id: HarnessId;
  label: string;
  display: string;
  short: string;
  logo?: string;
  mark?: string;
  manifest?: boolean;
  reload: string;
  profile: HarnessSpec["profile"];
  restore: HarnessSpec["restore"];
  hooks?: string[];
  agents?: string[];
  own: string[];
  infinitary: boolean;
  command?: string;
  // True when the harness's own folder, or a skill folder only it reads, exists on this computer. Packdeck does not look
  // for the program itself.
  folderFound: boolean;
  settingsFile?: string;
  // switch says how Packdeck turns a skill in that root off for this harness: through the harness's settings, or by moving
  // the folder, which every harness that reads the root sees.
  roots: { id: string; path: string; exists: boolean; shared: boolean; switch: "settings" | "folders" }[];
}

// Harness-owned home directories outside settings-backed harnesses so hook-only or agent-only
// setups for Copilot CLI, Kimi Code, OpenCode, and Cursor are also live-detected.
function ownHomeDirs(spec: HarnessSpec, homes: Homes): string[] {
  const dirs: string[] = [];
  const settingsHome = spec.settings ? homes[spec.settings.home] : undefined;
  if (settingsHome) dirs.push(settingsHome);
  if (spec.id === "copilot" && homes.copilot) dirs.push(homes.copilot);
  if (spec.id === "kimi") {
    if (homes.kimi) dirs.push(homes.kimi);
    if (homes.kimiCode) dirs.push(homes.kimiCode);
  }
  if (spec.id === "opencode" && homes.opencode) dirs.push(homes.opencode);
  if (spec.id === "cursor" && homes.cursor) dirs.push(homes.cursor);
  return dirs;
}

// What Packdeck sees of each harness on this computer, from the folders it already resolves; it runs nothing.
export function harnessReports(homes: Homes, specs = HARNESSES): HarnessReport[] {
  const shared = new Set(sharedRoots(specs));
  const rootsById = new Map(homes.skillRoots.map((root) => [root.id, root]));
  return specs.filter((spec) => spec.id !== "custom").map((spec) => {
    const roots = spec.reads.flatMap((id) => {
      const root = rootsById.get(id);
      return root ? [{ id, path: root.path, exists: fs.existsSync(root.path), shared: shared.has(id), switch: spec.configRoots.includes(id) ? ("settings" as const) : ("folders" as const) }] : [];
    });
    const home = spec.settings && homes[spec.settings.home];
    return {
      id: spec.id,
      label: spec.label,
      short: spec.short, display: spec.display, own: spec.own,
      manifest: spec.manifest, mark: spec.mark, logo: spec.logo, reload: spec.reload, profile: spec.profile, restore: spec.restore,
      hooks: spec.hooks, agents: spec.agents,
      infinitary: spec.infinitary,
      ...(spec.command ? { command: spec.command } : {}),
      folderFound: ownHomeDirs(spec, homes).some((dir) => fs.existsSync(dir)) || roots.some((root) => root.exists && spec.own.includes(root.id)),
      ...(home && spec.settings ? { settingsFile: path.join(home, spec.settings.file) } : {}),
      roots,
    };
  });
}

// Built-in agents whose folder Packdeck did not find. A skill switch acts only for found agents, so switching a skill
// never creates a missing agent's settings or moves a folder for it. An agent added from a manifest is never in this
// set: its manifest is the person's word that it is there.
export function absentAgents(homes: Homes): Set<HarnessId> {
  return new Set(harnessReports(homes).filter((report) => !report.folderFound).map((report) => report.id));
}
