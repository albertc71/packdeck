import fs from "node:fs";
import path from "node:path";
import type { HarnessId, Homes } from "./types.ts";

// One entry per harness Packdeck knows. `reads` lists, in the harness's own precedence order, every skill root it
// loads skills from; a root two harnesses both read (such as ~/.agents/skills) holds one copy that both load.
// This registry only says which harness reads which root; it does not keep a plugin from also carrying such a skill. `configRoots` are the roots whose skills
// the harness can switch off through its own settings, without moving a folder both sides read.
export interface HarnessSpec {
  id: HarnessId;
  label: string;
  // The coding harnesses Infinitary runs. Cursor and custom folders are Packdeck's own.
  infinitary: boolean;
  command?: string;
  reads: string[];
  configRoots: string[];
  // The roots only this harness reads: finding one on this computer shows the harness has been used here.
  own: string[];
}

export const HARNESSES: HarnessSpec[] = [
  { id: "claude", label: "Claude Code", infinitary: true, command: "claude", reads: ["claude"], configRoots: ["claude"], own: ["claude"] },
  { id: "codex", label: "Codex", infinitary: true, command: "codex", reads: ["agents", "codex"], configRoots: ["agents", "codex"], own: ["codex"] },
  { id: "antigravity", label: "Antigravity", infinitary: true, command: "agy", reads: ["agents", "gemini"], configRoots: ["gemini"], own: ["gemini"] },
  { id: "grok", label: "Grok Build CLI", infinitary: true, command: "grok", reads: ["grok", "agents", "claude", "cursor"], configRoots: ["grok", "agents", "claude", "cursor"], own: ["grok"] },
  { id: "pi", label: "Pi", infinitary: true, command: "pi", reads: ["pi", "agents"], configRoots: ["pi", "agents"], own: ["pi"] },
  { id: "copilot", label: "GitHub Copilot CLI", infinitary: true, command: "copilot", reads: ["copilot", "agents"], configRoots: [], own: ["copilot"] },
  { id: "kimi", label: "Kimi Code CLI", infinitary: true, command: "kimi", reads: ["kimi", "kimi-code", "config-agents", "agents", "claude", "codex"], configRoots: [], own: ["kimi", "kimi-code", "config-agents"] },
  { id: "opencode", label: "OpenCode", infinitary: true, command: "opencode", reads: ["opencode", "agents"], configRoots: [], own: ["opencode"] },
  { id: "cursor", label: "Cursor", infinitary: false, reads: ["cursor", "cursor-system"], configRoots: [], own: ["cursor", "cursor-system"] },
  { id: "custom", label: "Custom folders", infinitary: false, reads: [], configRoots: [], own: [] },
];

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
function sharedRoots(): string[] {
  const counts = new Map<string, number>();
  for (const spec of HARNESSES) for (const root of spec.reads) counts.set(root, (counts.get(root) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([root]) => root);
}

export interface HarnessReport {
  id: HarnessId;
  label: string;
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

// What Packdeck sees of each harness on this computer, from the folders it already resolves; it runs nothing.
export function harnessReports(homes: Homes): HarnessReport[] {
  const shared = new Set(sharedRoots());
  const rootsById = new Map(homes.skillRoots.map((root) => [root.id, root]));
  const settingsFor = (id: HarnessId): string | undefined =>
    id === "claude" ? path.join(homes.claude, "settings.json")
    : id === "codex" ? path.join(homes.codex, "config.toml")
    : id === "antigravity" ? path.join(homes.gemini, "skills.json")
    : id === "grok" ? path.join(homes.grok, "config.toml")
    : id === "pi" && homes.pi ? path.join(homes.pi, "settings.json")
    : undefined;
  const homeFor = (id: HarnessId): string | undefined =>
    id === "claude" ? homes.claude : id === "codex" ? homes.codex : id === "antigravity" ? homes.gemini : id === "grok" ? homes.grok : id === "pi" ? homes.pi : undefined;
  return HARNESSES.filter((spec) => spec.id !== "custom").map((spec) => {
    const roots = spec.reads.flatMap((id) => {
      const root = rootsById.get(id);
      return root ? [{ id, path: root.path, exists: fs.existsSync(root.path), shared: shared.has(id), switch: spec.configRoots.includes(id) ? ("settings" as const) : ("folders" as const) }] : [];
    });
    const home = homeFor(spec.id);
    return {
      id: spec.id,
      label: spec.label,
      infinitary: spec.infinitary,
      ...(spec.command ? { command: spec.command } : {}),
      folderFound: (home !== undefined && fs.existsSync(home)) || roots.some((root) => root.exists && spec.own.includes(root.id)),
      ...(settingsFor(spec.id) ? { settingsFile: settingsFor(spec.id) } : {}),
      roots,
    };
  });
}
