// What the panel reads from the engine's snapshot, and the wording rules shared by its screens.

export type HarnessId = "claude" | "codex" | "antigravity" | "grok" | "cursor" | "pi" | "custom"
export type HarnessSkillStateKind = "on" | "off-packdeck" | "off-external" | "custom-external" | "quarantined" | "read-only"
export type HarnessSkillState = {
  harness: HarnessId
  status: HarnessSkillStateKind
  detail?: string
  canToggle: boolean
  mode?: "config" | "quarantine"
}
export type InstalledSkill = {
  key: string
  packId: string
  rootId: string
  relativePath: string
  folderName: string
  name: string
  author: string
  directory: string
  isSymlink?: boolean
  symlinkTarget?: string
  system?: boolean
  harnesses: HarnessId[]
  states: HarnessSkillState[]
  quarantined: boolean
  linkedBy?: string[]
}
export type CustomSkillRoot = { id: string; path: string }

export type Skill = { name: string; packId: string; relativePath?: string; folderName?: string; system?: boolean; isSymlink?: boolean }
export type Pack = { id: string; author: string; source: string; commit?: string; libraryOnly?: boolean; skills: Skill[] }
export type Member = { packId: string; skillName?: string }
export type Profile = { name: string; on: boolean; members: Member[] }
export type Clash = { name: string; profiles: string[] }
export type Snapshot = {
  packs: Pack[]
  installed?: InstalledSkill[]
  profiles: Profile[]
  switches: Array<{ packId: string; name: string; enabled: boolean; harness?: HarnessId; relativePath?: string }>
  clashes: Clash[]
  singleSkillSwitch?: "on" | "off"
  customSkillRoots?: CustomSkillRoot[]
}
export type Reload = { agent: string; step: string }

export const HARNESS_LABELS: Record<HarnessId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  cursor: "Cursor",
  pi: "Pi",
  custom: "Custom",
}

declare global {
  interface Window {
    packdeckRequest: (name: string, input?: unknown) => Promise<any>
    packdeckZoom?: {
      get: () => Promise<number>
      set: (action: "in" | "out" | "reset") => Promise<number>
      onChange: (listener: (factor: number) => void) => () => void
    }
  }
}
export const request = (name: string, input?: unknown) => window.packdeckRequest(name, input)

export const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`

// The engine reports each agent's reload step as "Agent: run …" or "Agent: start a …", and the three agents Packdeck
// switches get a chip each. Other lines it starts with an agent's name, such as a Codex plugin it cannot manage,
// are long warnings that go to the plain notice, where they wrap. The sidebar always shows Grok as Installed-only,
// so the engine's fixed Grok line is not repeated.
export const RELOAD_AGENTS = ["Claude Code", "Codex", "Antigravity"]
export function report(result: any): { reload: Reload[]; notice: string } {
  const value = result?.report ?? result
  const reload: Reload[] = [], lines: string[] = []
  for (const effect of (value?.effects ?? []) as string[]) {
    const agent = RELOAD_AGENTS.find((name) => effect.startsWith(`${name}: `))
    const step = agent && effect.slice(agent.length + 2)
    if (agent && step && /^(?:run |start a )/.test(step)) reload.push({ agent, step })
    else if (!effect.startsWith("Grok Build: profiles and settings stay untouched")) lines.push(effect)
  }
  for (const item of (value?.commands ?? []) as Array<{ code: number; command: string; stderr?: string; stdout?: string }>) {
    if (item.code !== 0) lines.push(`${item.command}: ${item.stderr || item.stdout}`)
  }
  return { reload, notice: lines.join("\n") }
}
export const shortStep = (step: string) => step.replace(/^run /, "").replace(/^start a /, "")

export const grokOnly = (pack?: Pack) => pack?.id === "installed:grok"

const INSTALLED_PACK_META: Record<string, { title: string; dotFolder: string; aliases: string }> = {
  "installed:claude": { title: "Claude Code", dotFolder: "~/.claude/skills", aliases: "claude .claude .claude/skills" },
  "installed:codex": { title: "Codex", dotFolder: "~/.codex/skills", aliases: "codex .codex .codex/skills" },
  "installed:gemini": { title: "Antigravity", dotFolder: "~/.gemini/config/skills", aliases: "antigravity gemini .gemini .gemini/config/skills" },
  "installed:grok": { title: "Grok Build", dotFolder: "~/.grok/skills", aliases: "grok .grok .grok/skills" },
  "installed:agents": { title: "Shared agents", dotFolder: "~/.agents/skills", aliases: "agents shared .agents .agents/skills" },
  "installed:cursor": { title: "Cursor", dotFolder: "~/.cursor/skills", aliases: "cursor .cursor .cursor/skills" },
  "installed:cursor-system": { title: "Cursor (system)", dotFolder: "~/.cursor/skills-cursor", aliases: "cursor system .cursor .cursor/skills-cursor" },
  "installed:pi": { title: "Pi", dotFolder: "~/.pi/agent/skills", aliases: "pi .pi .pi/agent/skills" },
}

export function installedPackInfo(pack: Pick<Pack, "id" | "author" | "source">): { title: string; compactPath: string; searchText: string } | null {
  if (!pack.id.startsWith("installed:")) return null
  const known = INSTALLED_PACK_META[pack.id]
  if (known) {
    const normalizedSource = pack.source.replace(/\\/g, "/").replace(/\/+$/, "")
    const suffix = known.dotFolder.slice(1)
    const compactPath = normalizedSource.endsWith(suffix) ? known.dotFolder : pack.source
    return {
      title: known.title,
      compactPath,
      searchText: `${pack.id} ${known.title} ${known.dotFolder} ${known.aliases} ${pack.source}`.toLowerCase(),
    }
  }
  const parts = pack.source.replace(/[\\/]+$/, "").split(/[\\/]/)
  const basename = parts[parts.length - 1] || "Custom folder"
  return {
    title: basename,
    compactPath: pack.source,
    searchText: `${pack.id} ${basename} ${pack.source}`.toLowerCase(),
  }
}

export function packSwitchState(
  p: Pack,
  installed: InstalledSkill[],
  enabled: (pack: string, name: string) => boolean,
): { total: number; onCount: number; systemCount: number; checked: boolean; statusText: string } {
  if (p.id.startsWith("installed:")) {
    const items = installed.filter((item) => item.packId === p.id)
    if (items.length > 0) {
      const toggleable = items.filter((item) => !item.system && item.states.some((s) => s.canToggle))
      const onCount = toggleable.filter((item) => item.states.some((s) => s.status === "on" || s.status === "custom-external")).length
      const systemCount = items.filter((item) => item.system).length
      const total = toggleable.length
      return {
        total,
        onCount,
        systemCount,
        checked: onCount > 0,
        statusText: total === 0 ? (systemCount ? `${systemCount} system kept on` : "Read-only") : onCount === 0 ? "Off" : `${onCount}/${total} on`,
      }
    }
  }
  if (p.libraryOnly) return { total: 0, onCount: 0, systemCount: 0, checked: false, statusText: "Library-only" }
  const toggleable = p.skills.filter((s) => !s.system)
  const onCount = toggleable.filter((s) => enabled(p.id, s.name)).length
  const total = toggleable.length
  return {
    total,
    onCount,
    systemCount: p.skills.length - total,
    checked: onCount > 0,
    statusText: total === 0 ? "Empty" : onCount === 0 ? "Off" : `${onCount}/${total} on`,
  }
}

export function packTitle(pack: Pick<Pack, "id" | "author" | "source">): string {
  return installedPackInfo(pack)?.title ?? pack.id
}

export function packSearchHaystack(pack: Pick<Pack, "id" | "author" | "source">): string {
  const info = installedPackInfo(pack)
  return info ? info.searchText : `${pack.id} ${pack.author} ${pack.source}`.toLowerCase()
}
export const inProfile = (profile: Profile | undefined, pack: string, skill: string) =>
  Boolean(profile?.members.some((m) => m.packId === pack && (!m.skillName || m.skillName === skill)))

export function frontMatter(text: string): { description: string; lines: string[] } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n")
  let description = ""
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1)
    if (end > 0) {
      const body = lines.slice(1, end), at = body.findIndex((item) => /^description:/i.test(item))
      if (at >= 0) description = yamlValue(body[at].replace(/^description:\s*/i, ""), body.slice(at + 1))
      lines.splice(0, end + 1)
    }
  }
  return { description, lines }
}
// A YAML value may go on over indented lines: a | block keeps its line breaks, while a > block and a plain or quoted
// value fold lines into spaces and keep a blank line as a break. Indentation inside a block is not kept.
function yamlValue(first: string, rest: string[]): string {
  const more: string[] = []
  for (const item of rest) { if (item.trim() && !/^\s/.test(item)) break; more.push(item.trim()) }
  while (more.length && !more[more.length - 1]) more.pop()
  const block = /^([|>])(?:[+-]?\d?|\d[+-])\s*(?:#.*)?$/.exec(first)
  if (block?.[1] === "|") return more.join("\n")
  const fold = (items: string[]) => items.join("\n").split(/\n{2,}/).map((part) => part.replace(/\n/g, " ")).join("\n")
  return block ? fold(more) : fold([first.trim(), ...more]).replace(/^(['"])([\s\S]*)\1$/, "$2")
}
