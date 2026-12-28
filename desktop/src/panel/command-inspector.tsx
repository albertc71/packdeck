// A slash command's panel: what it does, whether agents have it and what stands in its way, then its folded parts.
import * as React from "react"

import { CodeView } from "./code/view"
import { canAddCommandToProfile, commandCanDirectToggle, commandDuplicateState, commandIsOn, commandTagKey, entityStateLabel, verifiedCommandAgents } from "./hub-shared"
import { wordList, type Profile, type SlashCommandRecord } from "./model"
import { AgentsPart, CopyButton, DuplicateBox, Facts, holdsMember, howToTurnOn, Missing, PanelShell, Part, Path, PROFILES_UNREAD, ProfilesPart, ReadText, Said, SourcePart, StateBox, TagsPart } from "./panel-parts"
import { usePanel } from "./panel-state"
import { PanelSwitch } from "./parts"

const UNSURE = "Publication status unverified"

// What an agent's own state says about this command. A pack's command repeats plain notes there, so only a doubt counts.
function warningsOf(cmd: SlashCommandRecord): string[] {
  const library = cmd.sourceKind === "library"
  return [...new Set(cmd.states.flatMap(({ detail, canToggle }) => {
    if (!detail) return []
    const unsure = detail.indexOf(UNSURE)
    if (library) return unsure >= 0 ? [detail.slice(unsure)] : []
    return !canToggle || unsure >= 0 ? [detail] : []
  }))]
}

export function CommandInspector({ commandId }: { commandId: string }) {
  const { state, commands, profiles, profilesError, labels, actions } = usePanel()
  const cmd = state.data ? (commands.find((item) => item.id === commandId) ?? null) : (state.commandRead?.command ?? null)
  if (!cmd) return <Missing name="Command not found" what="command" />

  const library = cmd.sourceKind === "library"
  const on = commandIsOn(cmd)
  const canToggle = commandCanDirectToggle(cmd)
  const active = cmd.activeInProfiles ?? []
  const duplicate = commandDuplicateState(cmd)
  const recipients = verifiedCommandAgents(cmd)
  const verified = recipients ? ` Verified for ${recipients}.` : ""
  const holds = (profile: Profile) => holdsMember(profile, cmd.packId, (m) => m.kind === "command" && (m.memberId ? m.memberId === cmd.id : m.packId === cmd.packId && m.memberName === cmd.name))
  const names = `${wordList(active)} ${active.length === 1 ? "profile" : "profiles"}`
  return (
    <PanelShell name={cmd.slashName}>
      {cmd.description ? <Said>{cmd.description}</Said> : null}
      {library && !on && profilesError ? <StateBox testId="command-state" {...PROFILES_UNREAD} /> : library ? (
        <StateBox testId="command-state" title={on ? "On" : "Off"} detail={on ? `From your ${names}.${verified}` : howToTurnOn(profiles.filter(holds))} />
      ) : (
        <StateBox testId="command-state" title={on ? "On" : "Off"} tone={cmd.quarantined && active.length ? "warn" : "plain"}
          detail={cmd.quarantined ? active.length ? `Packdeck moved this file aside, but a copy is still on in your ${names}.${verified}` : "Packdeck moved its file aside. Its switch puts it back." : active.length ? `Also on in your ${names}.${verified}` : canToggle ? undefined : "Packdeck cannot switch this command."}>
          <PanelSwitch checked={on} focusKey="panel-switch" label={`Switch command ${cmd.slashName}`} disabled={state.busy || !canToggle} onChange={() => actions.toggleCommand(cmd.id, !on)} />
        </StateBox>
      )}
      {warningsOf(cmd).map((text) => <StateBox key={text} tone={text.startsWith("Conflict:") ? "bad" : "warn"} title={text.startsWith("Conflict:") ? "Conflict" : "Check this"} detail={text.replace(/^Conflict:\s*/, "")} />)}
      {cmd.skillCollision ? <StateBox tone="warn" title="Same name as a skill" detail={cmd.skillCollision.detail} /> : null}
      {duplicate === "duplicate-name"
        ? <StateBox testId="duplicate-status" title={entityStateLabel(duplicate)} detail={cmd.duplicateStatus.detail} />
        : <DuplicateBox duplicate={cmd.duplicateStatus} fixable={false} />}
      <AgentsPart note={cmd.loadedBy?.length ? `Native targets: ${cmd.loadedBy.join(", ")}` : undefined} lines={cmd.states.map((s) => ({
        harness: s.harness, on: s.status === "on", text: entityStateLabel(s.status),
        label: `Toggle ${cmd.slashName} for ${labels[s.harness] ?? s.harness}`,
        onToggle: s.canToggle && canToggle && cmd.states.length === 1 ? () => actions.toggleCommand(cmd.id, !on) : null,
        fixed: library ? "Follows your profiles" : canToggle ? "The switch above turns it on or off for these agents together" : undefined,
      }))} />
      <ProfilesPart lines={profiles.map((profile) => holds(profile)
        ? { profile, holds: true }
        : canAddCommandToProfile(cmd, profile)
          ? { profile, holds: false, add: () => actions.addEntityToProfile(profile.name, cmd.packId, "command", cmd.id, cmd.name), focusKey: `command-add-profile:${cmd.id}:${profile.name}` }
          : { profile, holds: false })} />
      <Part id="says" title="What it says">
        <ReadText text={state.commandRead?.content} error={state.readerError}>{(content) => (
          <>
            <CopyButton key={content} text={content} />
            <CodeView testId="command-source" text={content} file={cmd.sourceFile} />
          </>
        )}</ReadText>
      </Part>
      <TagsPart tagKey={commandTagKey(commandId)} />
      <SourcePart packId={cmd.packId}>
        <Facts rows={[
          ["File", <Path key="file">{cmd.sourceFile}</Path>],
          ["Links to", cmd.isSymlink ? <Path key="link">{cmd.symlinkTarget ?? "another folder"}</Path> : null],
          ["Not written", cmd.notWritten],
          ["Left out", cmd.leftOut?.join(", ")],
          ["Fingerprint (SHA-256)", <Path key="sha">{cmd.sha256}</Path>],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}
