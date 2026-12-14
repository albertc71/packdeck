export const CREW_ID = "agent:infinitary-crew";
export const CREW_LABEL = "Infinitary crew";
export const CREW_RELOAD = `${CREW_LABEL}: start a new task`;
export const CREW_ROOTS = ["~/.agents/skills", "~/.claude/skills"] as const;
// Ask Packdeck also reads plugin descriptions and rejects unquoted, ambiguous local paths.
export const CREW_DETAIL = `Reads "~/.agents/skills", "~/.claude/skills" and turned-on Claude Code plugins while Infinitary's Global instructions and skills is on.`;
export const CREW_LIMITS = "A project's own skill of the same name wins inside that project. Organization policy can turn the reader off.";
export const CREW_UNKNOWN = "Infinitary's switch unknown";
export type CrewSource = "your-word" | "ask-infinitary";
export type CrewState = "hidden" | "on" | "off" | "unknown";
export type CrewCopy = { name: string; dir: string; folder: string; plugin?: { id: string; name: string } };
export type CrewBadge = { text: string; detail: string; warning?: string };
export type CrewConfig = { enabled: boolean; settings: Record<string, string> };
