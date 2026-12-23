// Names each folder Packdeck could not open or found emptied, each installed SKILL.md it could not read, and each library
// pack file or folder that keeps parts out of a tab, above what it could.
import { TriangleAlertIcon } from "@/components/icons"

import { count, keptInPlace, skillFile, unreadPackFilesForTab, unreadPackTitle } from "./model"
import { usePanel, type HubTab } from "./panel-state"

const reason = (code: string) => (code === "EACCES" || code === "EPERM" ? `permission denied, ${code}` : code)

function UnreadNotice({ label, title, detail, items }: { label: string; title: string; detail: string; items: Array<{ key: string; prefix?: string; path: string; fullPath?: string; code?: string; keeps?: string }> }) {
  return (
    <section
      aria-label={label}
      className="mx-auto mb-3 flex max-h-40 w-[calc(100%-64px)] max-w-[836px] shrink-0 gap-2 overflow-auto rounded-xl border border-warning-border bg-warning-soft px-3.5 py-2.5 text-[13px] text-warning-foreground max-[700px]:w-[calc(100%-48px)]"
    >
      <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p>
          <b className="font-semibold">{title}</b>
          {` ${detail}`}
        </p>
        <ul className="mt-1 flex flex-col gap-0.5 text-foreground">
          {items.map((item) => (
            <li key={item.key} className="[overflow-wrap:anywhere]">
              {item.prefix ? <><span className="font-semibold">{item.prefix}</span>{" "}</> : null}
              <span className="font-mono" title={item.fullPath}>{item.path}</span>
              {item.code ? <span className="text-muted-foreground">{` (${reason(item.code)})${item.keeps ? `, so Packdeck does not move ${item.keeps}` : ""}`}</span> : null}
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

export function ClosedAgentFolders() {
  const { state } = usePanel()
  const unopened = state.data?.unopenedFolders ?? []
  const agents = unopened.filter((folder) => folder.agentFolder && !folder.emptied)
  const emptied = unopened.filter((folder) => folder.emptied)
  const subagents = unopened.filter((folder) => folder.subagentFolder)
  const hooks = unopened.filter((folder) => folder.hookFolder)
  const commands = unopened.filter((folder) => folder.commandFolder)
  // The Third-party plugins tab lists what is in these folders and names them itself.
  const plugins = state.hubTab === "native-plugins" ? [] : unopened.filter((folder) => folder.pluginFolder)
  const goesOn = (it: string, what: string, until = `you can open ${it} again`) => `Switches, profile changes, Undo and Restore still work for ${what} and change nothing in ${it} until ${until}.`
  const profilePlugins = unopened.filter((folder) => folder.profilePlugin)
  const them = (folders: unknown[]) => (folders.length === 1 ? "it" : "them")
  return (
    <>
      {agents.length ? (
        <UnreadNotice
          label="Agent folders Packdeck could not open"
          title={`${count(agents.length, "agent folder")} could not be opened.`}
          detail={`Anything inside ${them(agents)} is missing here. ${goesOn(them(agents), "your other agents")}`}
          items={agents.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
      {emptied.length ? (
        <UnreadNotice
          label="Agent folders Packdeck found empty"
          title={`${count(emptied.length, "agent folder")} ${emptied.length === 1 ? "is" : "are"} empty.`}
          detail={`Packdeck changed something in ${them(emptied)} before. ${goesOn(them(emptied), "your other agents", "the files are back")} If you emptied ${them(emptied)} yourself, put any file in ${emptied.length === 1 ? "it" : "each"} and Packdeck uses ${them(emptied)} again.`}
          items={emptied.map((folder) => ({ key: folder.path, path: folder.path }))}
        />
      ) : null}
      {subagents.length ? (
        <UnreadNotice
          label="Subagent folders Packdeck could not open"
          title={`${count(subagents.length, "subagent folder")} could not be opened.`}
          detail={`Any subagent inside ${them(subagents)} is missing here. ${goesOn(them(subagents), `everything outside ${them(subagents)}`)}`}
          items={subagents.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
      {hooks.length ? (
        <UnreadNotice
          label="Hook folders Packdeck could not open"
          title={`${count(hooks.length, "hook folder")} could not be opened.`}
          detail={`Anything inside ${them(hooks)} is missing here.`}
          items={hooks.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
      {commands.length ? (
        <UnreadNotice
          label="Command folders Packdeck could not open"
          title={`${count(commands.length, "command folder")} could not be opened.`}
          detail={`Any command inside ${them(commands)} is missing here.`}
          items={commands.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
      {plugins.length ? (
        <UnreadNotice
          label="Plugins folders Packdeck could not open"
          title={`${count(plugins.length, "plugins folder")} could not be opened.`}
          detail={`Any profile's plugin inside ${them(plugins)} could not be checked, ${plugins.every((folder) => folder.switchesGoOn) ? "so Packdeck may miss a duplicate" : "and Packdeck may refuse to switch skills, hooks and profiles"} until you can open ${them(plugins)} again.`}
          items={plugins.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
      {profilePlugins.length ? (
        <UnreadNotice
          label="Profile plugin folders Packdeck could not open"
          title={`${count(profilePlugins.length, "profile plugin folder")} could not be opened.`}
          detail={`What an agent loads from ${them(profilePlugins)} could not be checked, so Packdeck may refuse to deduplicate or to switch a hook, or miss a duplicate, until you can open ${them(profilePlugins)} again.`}
          items={profilePlugins.map((folder) => ({ key: folder.path, ...folder }))}
        />
      ) : null}
    </>
  )
}

export function UnreadNotices() {
  const { state, installed } = usePanel()
  const folders = (state.data?.unopenedFolders ?? []).filter((folder) => !folder.agentFolder && !folder.subagentFolder && !folder.hookFolder && !folder.commandFolder && !folder.pluginFolder && !folder.profilePlugin)
  const skills = installed.filter((skill) => skill.unreadable)
  const held = installed.filter((skill) => keptInPlace(skill))
  return (
    <>
      {folders.length ? (
        <UnreadNotice
          label="Skill folders Packdeck could not open"
          title={`${count(folders.length, "skill folder")} could not be opened.`}
          detail={`Any skill inside ${folders.length === 1 ? "it" : "them"} is missing from this list.`}
          items={folders.map((folder) => ({
            key: folder.path,
            ...folder,
            keeps: held.filter((skill) => skill.unopenedInside?.some((inside) => inside.path === folder.path)).map((skill) => skill.name).join(" and "),
          }))}
        />
      ) : null}
      {skills.length ? (
        <UnreadNotice
          label="Skill files Packdeck could not read"
          title={`${count(skills.length, "skill file")} could not be read.`}
          detail={`Packdeck leaves ${skills.length === 1 ? "this skill" : "these skills"} alone and lists everything else as usual.`}
          items={skills.map((skill) => ({ key: skill.key, path: skillFile(skill), code: skill.unreadable! }))}
        />
      ) : null}
    </>
  )
}

const PACK_TAB_WORDS: Partial<Record<HubTab, { label: string; items: string }>> = {
  hooks: { label: "Pack hook files Packdeck could not read", items: "hooks" },
  mcp: { label: "Pack MCP server files Packdeck could not read", items: "MCP servers" },
  commands: { label: "Pack command files Packdeck could not read", items: "slash commands" },
  agents: { label: "Pack subagent files Packdeck could not read", items: "subagents" },
}

export function UnreadPackNotices({ tab }: { tab: HubTab }) {
  const { state } = usePanel()
  const words = PACK_TAB_WORDS[tab]
  const files = unreadPackFilesForTab(state.data?.unreadPackFiles, tab)
  if (!words || !files.length) return null
  return (
    <UnreadNotice
      label={words.label}
      title={`${unreadPackTitle(files)}.`}
      detail={`Any ${words.items} from ${files.length === 1 ? "it" : "them"} are missing here.`}
      items={files.map((item) => ({
        key: `${item.packId}\0${item.file}\0${item.is}`,
        prefix: item.packId,
        path: item.file,
        fullPath: item.path,
        code: item.code,
      }))}
    />
  )
}
