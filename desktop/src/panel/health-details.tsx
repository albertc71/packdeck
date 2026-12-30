// What a health row in Needs you opens into: the skills, files or settings behind it, and the one thing to do about them.
import * as React from "react"

import { Button } from "@/components/ui/button"

import { agentName } from "../../../src/harness-registry"
import { agentReach, nameList } from "./home-model"
import { SheetRow, SMALL } from "./home-parts"
import type { HealthRow, SecretServer } from "./health-needs"
import { usePanel, viewOn } from "./panel-state"

const List = ({ children }: { children: React.ReactNode }) => <ul className="list-none p-0 text-[13px]">{children}</ul>
const Next = ({ children }: { children: React.ReactNode }) => <p className="mt-1 text-[13px]">{children}</p>

export const secretAdvice = (count: number) =>
  `Put ${count === 1 ? "it in an environment variable" : "each one in an environment variable"}, and name the variable in the file instead.`

export function HealthDetails({ need }: { need: HealthRow }) {
  if (need.kind === "unseen") return <Unseen need={need} />
  if (need.kind === "secret") return <Secrets servers={need.servers} />
  if (need.kind === "clipped") return (
    <>
      <List>{need.skills.map((item, index) => <SheetRow key={index} title={item.skill} detail={`${item.chars.toLocaleString("en")} characters`} />)}</List>
      <Next>{need.skills[0].display} reads the first {need.skills[0].capChars.toLocaleString("en")}. Shorten the description in its SKILL.md or command file, or put what matters most first.</Next>
    </>
  )
  if (need.kind === "unread") return <Unread files={need.files} />
  return null
}

function Unread({ files }: { files: string[] }) {
  const { state, actions } = usePanel()
  return (
    <>
      <List>{files.map((file) => <SheetRow key={file} title={file} />)}</List>
      <Next>Each one is damaged, too large or closed to Packdeck. Fix that, then check again.</Next>
      <Button variant="outline" className={`mt-2 ${SMALL}`} data-focus-key="unread-again" disabled={state.busy} onClick={actions.refresh}>Check again</Button>
    </>
  )
}

function Unseen({ need }: { need: Extract<HealthRow, { kind: "unseen" }> }) {
  const { agents, profiles } = usePanel()
  const { display } = need.folders[0]
  const here = agentReach(agents).reached
  const reached = here.some((agent) => agent.id === need.agent)
  // The Grok Build desktop app takes no profile of its own, so no profile here can be told to bring it these.
  const through = need.agent === "cursor" && here.some((agent) => agent.id === "claude")
  const one = new Set(need.folders.flatMap((folder) => folder.skills).map((name) => name.toLowerCase())).size === 1
  const copy = `Copy ${one ? "it" : "the ones you want"} into a folder it reads.`
  return (
    <>
      <List>
        {need.folders.map((folder) => (
          <SheetRow key={folder.rootId} title={<span className="block max-h-40 overflow-y-auto">{nameList(folder.skills)}</span>}
            detail={`In ${folder.folder}${folder.readBy.length ? `, which ${nameList(folder.readBy)} ${folder.readBy.length === 1 ? "reads" : "read"}` : ""}`} />
        ))}
      </List>
      <Next>{reached ? `Add ${one ? "it" : "them"} to a profile ${profiles.some((profile) => profile.on) ? "that is on" : "and turn it on"}, and ${display} gets ${one ? "it" : "them"} too.` : `${through ? `${display} gets profiles through ${agentName("claude")}, from the copy saved when each was installed.` : `Profiles do not reach ${display}.`} ${copy}`}</Next>
    </>
  )
}

function Secrets({ servers }: { servers: SecretServer[] }) {
  const { state, actions } = usePanel()
  return (
    <>
      <List>
        {servers.map(({ server, file, project, agents, fields, id }) => (
          <SheetRow key={`${file}:${project}:${server}`} title={server} detail={`${nameList(fields)} in ${file}${project ? `, for the project ${project}` : ""}. Used by ${nameList(agents)}.`}>
            {id && viewOn(state.data, "inspector") ? <Button variant="outline" className={SMALL} data-focus-key={`secret:${id}`} aria-label={`Open ${server}`} onClick={() => actions.openMcpInspector(id, "config")}>Open</Button> : null}
          </SheetRow>
        ))}
      </List>
      <Next>{secretAdvice(servers.flatMap((server) => server.fields).length)}</Next>
    </>
  )
}
