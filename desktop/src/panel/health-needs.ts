// What the doctor's report and the blind spots put in Needs you, with no drawing in it: skills an agent cannot see,
// credentials written out in a tool server's file, descriptions cut short, and what could not be read.
import { agentName } from "../../../src/harness-registry.ts"
import { count, nameList } from "./hub-shared.ts"
import type { HarnessId, HealthReport, McpServerRecord } from "./model"

export type SecretServer = { server: string; file: string; project?: string; agents: string[]; fields: string[]; id?: string }
export type HealthRow =
  | { id: string; kind: "unseen"; title: string; detail: string; agent: string; folders: HealthReport["skippedFolders"] }
  | { id: string; kind: "secret"; title: string; detail: string; servers: SecretServer[] }
  | { id: string; kind: "clipped"; title: string; detail: string; skills: HealthReport["clippedDescriptions"] }
  | { id: string; kind: "unread"; title: string; detail: string; files: string[] }
  | { id: string; kind: "unchecked"; title: string; detail: string }
export type HealthNeed = HealthRow | { id: string; kind: "smaller"; title: string; detail: string; rows: HealthRow[] }

export type Health = { report: HealthReport | null; error: string; namedAtRead?: string[] }

function grouped<T>(items: T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>()
  for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
  return [...groups.values()]
}

const isPassword = (field: string) => /passw|passphrase|pwd/i.test(field)

function secretRow(report: HealthReport, servers: McpServerRecord[]): HealthRow[] {
  const found = grouped(report.findings.filter((finding) => finding.kind === "secret"), ({ server, file, project }) => JSON.stringify([server, file, project]))
    .map((findings): SecretServer => {
      const { server = "", file = "", project, harnesses = [] } = findings[0]
      // The list of tool servers leaves out a project's own, so one of the same name there is another server.
      const record = project ? undefined : servers.find((item) =>
        item.sourceKind === "installed" && item.name === server && item.harnesses.some((id) => harnesses.includes(id)) && file.replaceAll("\\", "/").endsWith(`/${item.relativePath}`))
      return { server, file, ...(project ? { project } : {}), agents: harnesses.map((id) => agentName(id as HarnessId)), fields: findings.map(({ field = "" }) => field), ...(record ? { id: record.id } : {}) }
    })
  if (!found.length) return []
  const fields = found.flatMap((server) => server.fields)
  const [one, many] = fields.every(isPassword) ? ["password", "passwords"] : fields.some(isPassword) ? ["password or key", "passwords or keys"] : ["key", "keys"]
  const files = new Set(found.map((server) => server.file)).size
  return [{
    id: "secret", kind: "secret", servers: found,
    title: `${fields.length === 1 ? `A ${one} is` : `${fields.length} ${many} are`} saved in ${files === 1 ? "a file" : `${files} files`}`,
    detail: `${nameList([...new Set(found.map((server) => server.server))], 3)} tool ${found.length === 1 ? "server" : "servers"}, ${nameList([...new Set(found.flatMap((server) => server.agents))], 3)}`,
  }]
}

// Whether a notice that names this file or folder speaks for the other path too: it is the same, or inside it.
export const covers = (folder: string, file: string) => file === folder || file.startsWith(folder + (folder.includes("\\") ? "\\" : "/"))

// One row for each agent that misses skills, one for every credential, one for each agent that cuts descriptions short,
// and one for what could not be read. Only the rows of further agents fold into one, since they miss no more than the
// agent in the open: a credential or a file that was not checked is never behind a press. Before the first profile the
// first screen's own grid shows which agent has which skill, and its button is the way to share them.
export function healthNeeds({ health, mcpServers, named = [], noProfile = false }: { health: Health; mcpServers: McpServerRecord[]; named?: string[]; noProfile?: boolean }): HealthNeed[] {
  const { report, error, namedAtRead = [] } = health
  if (error) return [{ id: "unchecked", kind: "unchecked", title: "Packdeck could not look for problems", detail: error }]
  if (!report) return []
  const unseen = grouped(noProfile ? [] : report.skippedFolders, (item) => item.harness).map((folders) => {
    const names = [...new Map(folders.flatMap((folder) => folder.skills).map((name) => [name.toLowerCase(), name])).values()]
    const { harness, display } = folders[0]
    return { size: names.length, row: {
      id: `unseen:${harness}`, kind: "unseen" as const, agent: harness, folders,
      title: `${display} cannot see ${count(names.length, "skill")}`,
      detail: names.length === 1 ? `${names[0]} sits in ${folders.length === 1 ? "a folder" : "folders"} it does not read` : `They sit in ${folders.length === 1 ? "a folder" : "folders"} it does not read`,
    } }
  })
  const clipped = grouped(report.clippedDescriptions, (item) => item.harness).map((skills) => ({ size: skills.length, row: {
    id: `clipped:${skills[0].harness}`, kind: "clipped" as const, skills,
    title: skills.length === 1 ? "A description is cut short" : `${skills.length} descriptions are cut short`,
    detail: skills.length === 1 ? `${skills[0].skill}, in ${skills[0].display}` : `In ${skills[0].display}`,
  } }))
  const largestFirst = <T extends { size: number }>(items: T[]) => [...items].sort((a, b) => b.size - a.size)
  const [firstUnseen, ...moreUnseen] = largestFirst(unseen).map(({ row }) => row)
  const [firstClipped, ...moreClipped] = largestFirst(clipped).map(({ row }) => row)
  // While the next check runs, a folder that just reopened must not turn its old notice into a new warning.
  const covered = [...named, ...namedAtRead]
  const files = report.unread.filter(({ path }) => !covered.some((folder) => covers(folder, path))).map(({ file }) => file)
  const rows: HealthNeed[] = [
    ...(firstUnseen ? [firstUnseen] : []),
    ...secretRow(report, mcpServers),
    ...(firstClipped ? [firstClipped] : []),
    ...(files.length ? [{
      id: "unread", kind: "unread" as const, files,
      title: files.length === 1 ? `Packdeck could not read ${files[0]}` : `Packdeck could not read ${files.length} files or folders`,
      detail: files.length === 1 ? "Problems in it are not listed here" : "Problems in them are not listed here",
    }] : []),
  ]
  const rest = [...moreUnseen, ...moreClipped]
  // A fold of one takes the place of the row it hides.
  if (rest.length > 1) rows.push({ id: "smaller", kind: "smaller", title: `${rest.length} smaller things`, detail: "", rows: rest })
  else rows.push(...rest)
  return rows
}
