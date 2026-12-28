// A subagent's panel: what it is for, whether its agents have it, then its folded parts.
import * as React from "react"

import { TerminalIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import { languageOf } from "./code/text"
import { CodeView } from "./code/view"
import { MEDIUM } from "./home-parts"
import { agentCanDirectToggle, agentIsOn, agentStatusLabel, agentTagKey, canAddAgentToProfile, entityStateLabel } from "./hub-shared"
import { wordList, type Profile } from "./model"
import { AgentsPart, CopyButton, Doings, DuplicateBox, Facts, holdsMember, howToTurnOn, Missing, PanelShell, Part, Path, PROFILES_UNREAD, ProfilesPart, ReadText, Said, SourcePart, StateBox, TagsPart } from "./panel-parts"
import { usePanel } from "./panel-state"
import { PanelSwitch } from "./parts"

const setting = (value: unknown) => Array.isArray(value) ? value.map(String).join(", ") : value !== null && typeof value === "object" ? JSON.stringify(value) : String(value)

export function AgentInspector({ agentId }: { agentId: string }) {
  const { state, subagents, profiles, profilesError, labels, actions } = usePanel()
  const agent = state.data ? (subagents.find((item) => item.id === agentId) ?? null) : (state.agentRead?.agent ?? null)
  if (!agent) return <Missing name="Subagent not found" what="subagent" />

  const read = state.agentRead
  const library = agent.sourceKind === "library"
  const on = agentIsOn(agent)
  const holds = (profile: Profile) => holdsMember(profile, agent.packId, (m) => m.kind === "agent" && (m.memberId === agent.id || (m.packId === agent.packId && m.memberName === agent.name)))
  const holders = profiles.filter(holds)
  const from = holders.filter((profile) => profile.on).map((profile) => profile.name)
  const settings = Object.entries(read?.frontmatter ?? agent.frontmatter ?? {})
  return (
    <PanelShell name={agent.name}>
      {agent.description ? <Said>{agent.description}</Said> : null}
      {library && profilesError ? <StateBox testId="agent-state" {...PROFILES_UNREAD} /> : library ? (
        <StateBox testId="agent-state" title={from.length ? "On" : "Off"} detail={from.length ? `From your ${wordList(from)} ${from.length === 1 ? "profile" : "profiles"}` : howToTurnOn(holders)} />
      ) : (
        <StateBox testId="agent-state" title={on ? "On" : agentStatusLabel(agent) === "Read-only" ? "Read-only" : "Off"} detail={agent.quarantined ? "Packdeck moved its file aside. Its switch puts it back." : agentCanDirectToggle(agent) ? undefined : agent.states.find((s) => s.detail)?.detail ?? "Packdeck cannot switch this subagent."}>
          <PanelSwitch checked={on} focusKey="panel-switch" label={`Switch agent ${agent.name}`} disabled={state.busy || !agentCanDirectToggle(agent)} onChange={() => actions.toggleAgentEntity(agent.id, !on)} />
        </StateBox>
      )}
      <DuplicateBox duplicate={agent.duplicateStatus} fixable={agent.canDeduplicate ?? false} />
      <Doings>
        <Button variant="outline" className={MEDIUM} data-focus-key="inspector-test-terminal" data-testid="inspector-test-terminal" onClick={() => actions.openTerminalTest({ kind: "agent", id: agent.id })}><TerminalIcon data-icon="inline-start" />Test in terminal</Button>
      </Doings>
      <AgentsPart lines={agent.states.map((s) => ({
        harness: s.harness, on: s.status === "on", text: library ? "Follows your profiles" : [entityStateLabel(s.status), s.detail].filter(Boolean).join(" · "),
        label: `Toggle ${agent.name} for ${labels[s.harness] ?? s.harness}`,
        onToggle: s.canToggle && !library ? () => actions.toggleAgentEntity(agent.id, s.status !== "on", s.harness) : null,
        ...(library ? { fixed: "Follows your profiles" } : {}),
      }))} />
      <ProfilesPart lines={profiles.map((profile) => holds(profile) || !canAddAgentToProfile(agent)
        ? { profile, holds: holds(profile) }
        : { profile, holds: false, add: () => actions.addEntityToProfile(profile.name, agent.packId, "agent", agent.id, agent.name), focusKey: `agent-add-profile:${profile.name}` })} />
      <Part id="says" title="What it says">
        <ReadText text={read?.content} error={state.readerError}>{(content) => (
          <>
            <div className="flex flex-wrap gap-2"><CopyButton key={read!.body} label="Copy prompt" text={read!.body} /><CopyButton key={content} label="Copy whole file" text={content} /></div>
            <AgentPrompt body={read!.body} content={content} file={agent.sourceFile} />
          </>
        )}</ReadText>
      </Part>
      <Part id="setup" title="Model and tools" note={agent.model || undefined}>
        <Facts rows={[
          ["Model", agent.model || "The one your agent uses", "agent-model"],
          ["Tools", agent.tools?.length ? agent.tools.join(", ") : "Every tool your agent allows", "agent-tools"],
          ["Everything set at the top of its file", settings.length ? <SettingsList key="settings" settings={settings} /> : "Nothing", "agent-frontmatter"],
        ]} />
      </Part>
      <TagsPart tagKey={agentTagKey(agentId)} />
      <SourcePart packId={agent.packId}>
        <Facts rows={[
          ["File", <Path key="file">{agent.sourceFile}</Path>],
          ["Links to", agent.isSymlink ? <Path key="link">{agent.symlinkTarget ?? "another folder"}</Path> : null],
          ["Kind", agent.agentKind === "persona" ? "Persona" : "Subagent"],
          ["Fingerprint (SHA-256)", <Path key="sha">{agent.sha256}</Path>],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}

const SettingsList = ({ settings }: { settings: Array<[string, unknown]> }) => (
  <ul className="grid gap-0.5">{settings.map(([field, value]) => <li key={field} className="font-mono text-xs"><span className="text-muted-foreground">{field}: </span>{setting(value)}</li>)}</ul>
)

// The prompt, colored, numbered and checked as the lines it holds in its file.
function AgentPrompt({ body, content, file }: { body: string; content: string; file: string }) {
  // Only the blank lines around it are left out; trim() would also drop hidden characters.
  const prompt = body.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, "")
  if (!prompt.trim()) return <p>This file holds no prompt.</p>
  // The body ends the file, so its last occurrence is the one, even when the front matter repeats it.
  const startLine = content.slice(0, content.lastIndexOf(prompt)).split("\n").length
  return <CodeView testId="agent-raw-prompt" text={prompt} lang={languageOf(file, content) ?? "markdown"} checkAs={file} checked={content} startLine={startLine} />
}
