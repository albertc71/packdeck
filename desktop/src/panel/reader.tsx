// What the panel beside the list holds: the open skill, hook, mod, subagent, tool server or command.
import * as React from "react"

import { FileIcon, LockIcon, SparklesIcon, TerminalIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

import { agentName } from "../../../src/harness-registry"
import { skillNameKey } from "../../../src/skill-folder"
import { CodeView } from "./code/view"
import { AgentInspector } from "./agent-inspector"
import { CommandInspector } from "./command-inspector"
import { clashEffect, type ClashNeed } from "./home-model"
import { MEDIUM, Refusal, SMALL } from "./home-parts"
import { HookInspector } from "./hook-inspector"
import { movesSharedFolder, omissionLabel, omissionReason } from "./hub-shared"
import { keptOn, savedOnlyDetail, skillEntry } from "./library-model"
import { isMarkdown, Markdown } from "./markdown"
import { McpInspector } from "./mcp-inspector"
import { ModInspector } from "./mod-inspector"
import {
  agentList,
  count,
  frontMatter,
  grokOnly,
  inProfile,
  keptByLink,
  lockReasons,
  NO_READER_NOTE,
  packTitle,
  readerless,
  request,
  SAVED_COPY_PACK_ID,
  SHARED_FOLDER_WARNING,
  skillTagKey,
  switchedCopies,
  wordList,
  type CatalogSkill,
} from "./model"
import { ClashDialog } from "./needs-you"
import { AgentsPart, CopyButton, Doings, DuplicateBox, Facts, howToTurnOn, PanelShell, Part, Path, PROFILES_UNREAD, ProfilesPart, ReadText, Said, SourcePart, StateBox, TagsPart } from "./panel-parts"
import { usePanel, viewOn, type ReaderTarget } from "./panel-state"
import { builtLabel, builtTitle, PanelSwitch, SharedSwitchBadge, switchLabel } from "./parts"
import { CapabilityReach, reachNote } from "./reach-card"

type SkillReaderTarget = Extract<ReaderTarget, { skill: string }>

export function Reader() {
  const r = usePanel().state.reader
  if (!r) return null
  if (r.kind === "hook") return <HookInspector key={r.hookId} hookId={r.hookId} />
  if (r.kind === "agent") return <AgentInspector key={r.agentId} agentId={r.agentId} />
  if (r.kind === "mcp") return <McpInspector key={r.mcpId} mcpId={r.mcpId} />
  if (r.kind === "command") return <CommandInspector key={r.commandId} commandId={r.commandId} />
  if (r.kind === "mod") return <ModInspector modId={r.modId} />
  return <SkillReader key={JSON.stringify([r.pack, r.skill, r.relativePath, r.studioKey])} r={r} />
}

const isUsing = (status: string) => status === "on" || status === "custom-external"

function useSkill(r: SkillReaderTarget) {
  const { packFor, installed, getCatalog, getSkillDuplicates } = usePanel()
  const pack = packFor(r.pack)
  const folder = installed.find((item) => item.packId === r.pack && item.name === r.skill && (!r.relativePath || item.relativePath === r.relativePath))
  const key = r.key ?? folder?.key ?? skillTagKey(r.pack, r.skill, r.relativePath ?? pack?.skills.find((s) => s.name === r.skill)?.relativePath)
  const catalog = getCatalog()
  const item = catalog.find((entry) => entry.key === key)
    ?? catalog.find((entry) => entry.packId === r.pack && entry.name === r.skill && (!r.relativePath || entry.relativePath === r.relativePath))
    ?? catalog.find((entry) => entry.savedOnly && skillNameKey(entry.name) === skillNameKey(r.skill))
  return { pack, key, item, duplicate: getSkillDuplicates().get(key), path: folder?.relativePath ?? r.relativePath }
}

function SkillReader({ r }: { r: SkillReaderTarget }) {
  const { state, tags, generation, actions } = usePanel()
  const { pack, key, item, duplicate, path } = useSkill(r)
  const read = React.useRef(generation)
  const reread = React.useRef(actions.rereadSkill)
  reread.current = actions.rereadSkill
  React.useEffect(() => {
    if (read.current === generation) return
    read.current = generation
    reread.current()
  }, [generation])

  const busy = state.busy || state.readerRefreshing
  const said = state.text === null ? "" : frontMatter(state.text).description
  const canImprove = viewOn(state.data, "studio")
  const copy = (mode: "improve" | "fork", name?: string) => actions.improve(r.pack, r.skill, path, mode, name, r.studioKey)
  const failed = state.copyFailed
  const renaming = failed && failed.studioKey === r.studioKey && failed.pack === r.pack && failed.skill === r.skill && failed.relativePath === path ? failed : null
  const details = state.skillDetails
  if (item?.savedOnly) {
    const stale = Boolean(item.saved?.refresh.length)
    return (
      <PanelShell name={item.name}>
        <StateBox
          tone="warn"
          title={`Still on in ${agentName("cursor")}`}
          detail={savedOnlyDetail(item.saved)}
          testId="skill-state"
        />
        {stale ? (
          <div className="mt-4 grid gap-3 text-[13px] text-muted-foreground">
            {item.saved!.refresh.map((copy) => <SavedRefresh key={copy.profile} skill={item.name} {...copy} />)}
          </div>
        ) : null}
        <SkillAgents r={r} item={item} />
      </PanelShell>
    )
  }
  if (!item && r.pack === SAVED_COPY_PACK_ID) {
    return (
      <PanelShell name={r.skill}>
        <StateBox title="No longer loaded" detail="Claude Code's saved copy no longer holds this skill." testId="skill-state" />
      </PanelShell>
    )
  }
  return (
    <PanelShell name={r.skill}>
      {said ? <Said>{said}</Said> : null}
      {item ? <SkillState r={r} item={item} /> : state.data ? <StateBox title="No longer in your library" detail="Packdeck shows the last file it read." /> : null}
      <SkillClash r={r} />
      <DuplicateBox duplicate={duplicate} fixable={duplicate?.canDeduplicate ?? false} />
      <Doings>
        <Button variant="outline" className={MEDIUM} data-focus-key="inspector-test-terminal" data-testid="inspector-test-terminal" onClick={() => actions.openTerminalTest({ kind: "skill", packId: r.pack, name: r.skill, ...(path ? { relativePath: path } : {}), ...(r.studioKey ? { studioKey: r.studioKey } : {}) })}>
          <TerminalIcon data-icon="inline-start" />Test in terminal
        </Button>
        {canImprove ? <Button variant="outline" className={MEDIUM} data-focus-key="improve" disabled={busy} title="An AI works on a copy. Your skill stays as it is." onClick={() => copy("improve")}><SparklesIcon data-icon="inline-start" />Improve</Button> : null}
      </Doings>
      {renaming ? <NameTheCopy busy={busy} onName={(name) => copy(renaming.mode, name)} /> : null}
      {item ? <SkillAgents r={r} item={item} /> : null}
      <SkillProfiles r={r} />
      <Part id="says" title="What it says" note={state.readerError ? "Can't be read" : undefined}>
        <ReadText text={state.text} error={state.readerError}>{(text) => isMarkdown(state.file) ? <Markdown text={text} file={state.file} /> : <CodeView text={text} file={state.file} />}</ReadText>
      </Part>
      <Part id="check" title="Safety check" note={details ? reachNote(details.reach) : undefined}>
        <ReadText text={state.text} error={state.readerError}>{() => (
          <>
            {details ? <CapabilityReach reach={details.reach} scope="This check reads the skill's instructions, not the rest of the pack." /> : <p>There is nothing here to check.</p>}
            {details && (details.context === "fork" || details.agent) ? (
              <div role="group" aria-label="Skill agent binding">
                {details.context === "fork" ? <p>Claude Code runs this skill in a separate agent context.</p> : null}
                {details.agent ? <p>Declared agent: <Path>{details.agent}</Path></p> : null}
              </div>
            ) : null}
          </>
        )}</ReadText>
        {item?.system ? <p>System skill: protected from bulk disable.</p> : null}
      </Part>
      <TagsPart tagKey={key} />
      <SourcePart packId={r.pack} skills title="Files and source" note={state.files.length ? count(state.files.length, "file") : undefined}>
        <SkillFiles r={r} />
        {canImprove ? <div><Button variant="outline" className={SMALL} data-focus-key="fork" disabled={busy} title="Copies this skill under a new name. Your skill stays as it is." onClick={() => copy("fork")}>Fork</Button></div> : null}
        <Facts rows={[
          ["Where it is", item ? item.compactPath : null],
          ["Links to", item?.isSymlink ? <Path>{item.installed?.symlinkTarget ?? "another folder"}</Path> : null],
          ["How it was made", pack?.builtWithAi ? <span title={builtTitle(pack.builtWithAi)}>{builtLabel(pack.builtWithAi)}</span> : null],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}

function SkillState({ r, item }: { r: SkillReaderTarget; item: CatalogSkill }) {
  const { state, profiles, enabled, labels, packFor, actions } = usePanel()
  const pack = packFor(r.pack)
  const entry = skillEntry(item, undefined)
  const { installed } = item
  const kept = keptByLink(item)
  const reasons = kept ? [kept.detail] : installed ? lockReasons(installed, labels) : []
  const unread = Boolean(installed && readerless(installed))
  const using = entry.on ? item.states.filter((s) => isUsing(s.status) && !item.missingFor?.includes(s.harness)).length : 0
  const holders = profiles.filter((profile) => inProfile(profile, r.pack, r.skill, r.relativePath))
  const from = holders.filter((profile) => profile.on).map((profile) => profile.name)
  const idle = entry.control.type === "switch" && entry.control.idle
  const profilesUnread = entry.control.type === "switch" && entry.control.profilesUnread
  const where = installed ? `Found in ${item.compactPath}` : from.length ? `From your ${wordList(from)} ${from.length === 1 ? "profile" : "profiles"}` : `From ${pack ? packTitle(pack) : r.pack}`
  const elsewhere = item.states.filter((s) => s.status === "on-elsewhere").map((s) => labels[s.harness] ?? s.harness)
  const held = entry.on ? null : keptOn(item)
  const omitted = !installed && item.isOn && item.omissions?.length ? item.omissions : null
  const omittedSummary = omitted ? omitted.map(omissionLabel).join(" · ") : ""
  const omittedDetail = omitted ? [...new Set(omitted.map(omissionReason))].join(" ") : ""
  const readOnly = Boolean(installed && !item.isOn && !item.canToggle && item.states.some((s) => s.status === "read-only") && !item.states.some((s) => s.status === "off-packdeck" || s.status === "off-external" || s.status === "quarantined"))
  const [title, detail] = held ? [`Still on in ${agentList(item.kept)}`, `${held.why}.`]
    : elsewhere.length ? [`Still on in ${wordList(elsewhere)}`, "Packdeck moved this copy aside, but another folder still holds one. Its switch puts this copy back."]
    : item.quarantined ? ["Off", "Packdeck moved its files aside. Its switch puts them back."]
    : unread ? ["No agent reads it", NO_READER_NOTE]
    : pack?.libraryOnly ? ["Only in your library", "No agent can use it from this pack."]
    : omitted && !item.activeInProfile ? [omittedSummary, omittedDetail]
    : profilesUnread ? [PROFILES_UNREAD.title, PROFILES_UNREAD.detail]
    : idle ? ["No profile that is on uses it", howToTurnOn(holders)]
    : omitted ? [using ? `On in ${count(using, "agent")}` : "Partly active", `${omittedSummary}. ${omittedDetail}`]
    : entry.on ? [using ? `On in ${count(using, "agent")}` : "On", where]
    : readOnly ? ["Read-only", where] : ["Off", where]
  const copies = switchedCopies(pack, r.skill)
  // Rows and this box ask the same questions, so they always offer the same switch.
  const locked = !(item.canToggle || kept) || (unread && !item.quarantined)
  return (
    <StateBox tone={held || elsewhere.length || omitted ? "warn" : "plain"} title={title} detail={<>{detail}{reasons.length ? <span data-testid="skill-lock" className="mt-1.5 flex gap-1.5"><LockIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" /><span>{reasons.map((reason) => <span key={reason} className="block">{reason}</span>)}</span></span> : null}{locked ? null : <SharedSwitchBadge className="mt-1.5 flex" pack={r.pack} name={r.skill} copies={copies} reach={item.reach} />}</>} testId="skill-state">
      <PanelSwitch checked={item.isOn} allowedOnly={idle} profilesUnread={profilesUnread} focusKey="panel-switch" label={switchLabel(`Switch ${r.skill}`, copies, r.pack, item.reach)} disabled={state.busy || state.readerRefreshing || locked}
        onChange={() => installed ? actions.toggleInstalled(r.pack, installed.relativePath, !item.isOn) : actions.toggleSkill(r.pack, r.skill, r.relativePath)} />
    </StateBox>
  )
}

function SkillClash({ r }: { r: SkillReaderTarget }) {
  const { needs, profiles } = usePanel()
  const [open, setOpen] = React.useState(false)
  const need = needs.find((item): item is ClashNeed => item.kind === "clash" && (item.clash.kind ?? "skill") === "skill" && item.clash.name.toLowerCase() === r.skill.toLowerCase())
  if (!need || !need.clash.profiles.some((name) => inProfile(profiles.find((profile) => profile.name === name), r.pack, r.skill, r.relativePath))) return null
  const same = need.versions === 1
  return (
    <>
      <StateBox tone="warn" title={same ? "Two profiles hold it" : "Two versions are on"} detail={same ? "Your agents need it only once." : clashEffect(need.clash)}>
        <Button variant="outline" className={`${SMALL} shrink-0 text-foreground`} data-focus-key="panel-clash" onClick={() => setOpen(true)}>Choose</Button>
      </StateBox>
      {open ? <ClashDialog need={need} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

function NameTheCopy({ busy, onName }: { busy: boolean; onName: (name: string) => void }) {
  const [name, setName] = React.useState("")
  return (
    <form className="mt-3 flex items-center gap-2" aria-label="Name the copy" onSubmit={(event) => { event.preventDefault(); onName(name.trim()) }}>
      <Input aria-label="Name for the copy" placeholder="a-new-name" className="h-8 min-w-0 flex-1 text-[13px]" value={name} onChange={(event) => setName(event.target.value)} />
      <Button type="submit" variant="outline" className={SMALL} disabled={busy || !name.trim()}>Copy under this name</Button>
    </form>
  )
}

const STATUS_WORDS: Record<string, string> = {
  on: "On", "custom-external": "On in the agent's settings", "off-packdeck": "Off", "off-external": "Off in the agent's settings", quarantined: "Moved aside", "on-elsewhere": "Still on", "read-only": "Read-only",
}

function SkillAgents({ r, item }: { r: SkillReaderTarget; item: CatalogSkill }) {
  const { enabled, labels, packFor, actions } = usePanel()
  const pack = packFor(r.pack)
  const { installed } = item
  if (installed && readerless(installed)) return <AgentsPart everyAgent lines={[]}><p>{NO_READER_NOTE}{installed.quarantined ? " Packdeck moved it; its switch puts it back." : ""}</p></AgentsPart>
  if (pack?.libraryOnly) return <AgentsPart everyAgent lines={[]}><p>Library-only manifest pack: cannot be switched on in agents.</p></AgentsPart>
  const idle = !installed && item.isOn && !item.activeInProfile
  return (
    <AgentsPart everyAgent lines={item.states.map((s) => {
      const on = isUsing(s.status), agent = labels[s.harness] ?? s.harness, shared = movesSharedFolder(s)
      const omittedHere = !installed && on ? item.omissions?.filter((row) => row.missing.includes(s.harness)) ?? [] : []
      const missingHere = !installed && on && Boolean(item.missingFor?.includes(s.harness))
      const omissionText = omittedHere.map(omissionLabel).join(" · ")
      const words = missingHere ? omissionText
        : omittedHere.length ? `${STATUS_WORDS[s.status] ?? s.status} · ${omissionText}`
        : idle && on ? `On ${item.activeInProfile === undefined ? "if" : "once"} a profile that is on holds it`
        : STATUS_WORDS[s.status] ?? s.status
      const saved = s.harness === "cursor" ? item.saved : undefined
      // A kept skill's detail opens with what it is, so it needs no other word before it.
      const own = item.kept.includes(s.harness) && s.detail ? s.detail : [words, s.detail].filter(Boolean).join(" · ")
      return {
        harness: s.harness, on, idle: !saved && (idle || missingHere) && on, warn: shared || omittedHere.length > 0,
        text: !saved ? own : saved.only ? `On ${saved.through}` : `${own} · also ${saved.through}`,
        // This copy is already moved away, so for an agent that loads another one a switch would show the wrong state.
        press: s.status === "on-elsewhere" ? "Put back" : undefined,
        label: s.status === "on-elsewhere" ? `Put this copy of ${r.skill} back` : installed
          ? `Toggle ${r.skill} for ${agent}${shared ? `. ${SHARED_FOLDER_WARNING} ${s.detail ?? ""}` : ""}`
          : switchLabel(`Toggle ${r.skill} for ${agent}`, item.copies, r.pack, enabled.reach(r.pack, r.skill, [s.harness], !on)),
        onToggle: !(s.canToggle || s.offAnyway) ? null : () => installed ? actions.toggleInstalled(r.pack, installed.relativePath, !on, s.harness) : actions.toggleSkillFor(r.pack, r.skill, s.harness, !on),
      }
    })}>
      {installed || item.savedOnly ? null : <SwitchReason r={r} item={item} />}
      {item.savedOnly ? null : item.saved?.refresh.map((copy) => <SavedRefresh key={copy.profile} skill={r.skill} {...copy} />)}
      {item.crew ? <p title={item.crew.detail}>{item.crew.text}</p> : null}
      {item.crew?.warning ? <p className="text-warning-foreground">{item.crew.warning}</p> : null}
    </AgentsPart>
  )
}

// Switching the skill off leaves Claude Code's saved copy as it was, and Claude Code does not renew it on its own.
function SavedRefresh({ skill, profile, commands }: { skill: string; profile: string; commands: string[] }) {
  return (
    <div className="grid justify-items-start gap-2" data-testid="saved-refresh">
      <p>Claude Code's saved copy of {profile} still holds {skill}. To take it out, run {commands.length === 1 ? "this" : "these"} in a terminal, then start a new session in {agentName("cursor")}.</p>
      <div className="w-full min-w-0"><CodeView text={commands.join("\n")} lang="bash" checkAs={null} label="Terminal commands" height="max-h-72" /></div>
      <CopyButton key={commands.join("\n")} text={commands.join("\n")} label={commands.length === 1 ? "Copy command" : "Copy commands"} />
    </div>
  )
}

function SwitchReason({ r, item }: { r: SkillReaderTarget; item: CatalogSkill }) {
  const { state, enabled, labels, packFor } = usePanel()
  const off = enabled.agents.filter((agent) => !enabled(r.pack, r.skill, agent, r.relativePath))
  const saved = state.data?.switches.find((item) => item.packId === r.pack && item.name === r.skill && (!item.relativePath || item.relativePath === r.relativePath))
  // The desktop app is no switch's agent, but a saved copy can leave it with the skill.
  const switched = enabled.kept(r.pack, r.skill)
  const kept = [...switched, ...(item.saved && item.kept.includes("cursor") ? ["cursor" as const] : [])]
  const stillHas = kept.length ? `, but ${agentList(kept)} still ${kept.length === 1 ? "has" : "have"} ${r.skill}` : ""
  return (
    <p data-testid="switch-reason">
      {grokOnly(packFor(r.pack)) ? `${agentName("grok")}: switched in ~/.grok/config.toml`
        : (enabled.agents.length ? off.length === enabled.agents.length : !enabled(r.pack, r.skill, undefined, r.relativePath)) ? `Packdeck switched it off${stillHas}`
        : off.length && enabled.agents.every((id) => off.includes(id) || kept.includes(id)) ? `Packdeck switched it off${stillHas}`
        : off.length ? `Off for ${off.map((id) => labels[id]).join(", ")}${stillHas}. Profiles decide for other agents.`
        : saved?.enabled ? "Packdeck switched it on"
        : switched.length ? `Packdeck switched it off${stillHas}`
        : `No Packdeck switch: profiles decide${stillHas}`}
    </p>
  )
}

function SkillProfiles({ r }: { r: SkillReaderTarget }) {
  const { profiles, packFor, memberSkills, actions } = usePanel()
  const pack = packFor(r.pack)
  const joins = Boolean(pack) && !grokOnly(pack) && !pack!.libraryOnly
  return <ProfilesPart lines={profiles.map((profile) => {
    if (inProfile(profile, r.pack, r.skill, r.relativePath)) return { profile, holds: true }
    if (!joins) return { profile, holds: false }
    // A profile holds one skill of a name, so another one there has to leave first.
    const taken = memberSkills(profile).some((skill) => skill.name === r.skill)
    return taken ? { profile, holds: false, why: "Holds another with this name" } : { profile, holds: false, add: () => actions.addMember(profile.name, r.pack, r.skill, r.relativePath), focusKey: `skill-add-profile:${profile.name}` }
  })} />
}

function SkillFiles({ r }: { r: SkillReaderTarget }) {
  const { state } = usePanel()
  const [picked, setPicked] = React.useState("")
  const file = state.files.includes(picked) ? picked : state.file
  return (
    <>
      {state.files.length > 1 ? (
        <ul aria-label="Files" className="grid gap-0.5">
          {state.files.map((item) => (
            <li key={item}><Button variant={item === file ? "secondary" : "ghost"} aria-pressed={item === file} data-focus-key={`file:${item}`} className="h-auto min-h-8 w-full justify-start rounded-lg px-2.5 py-1.5 text-left font-mono text-xs font-normal whitespace-normal [overflow-wrap:anywhere]" onClick={() => setPicked(item)}><FileIcon data-icon="inline-start" />{item}</Button></li>
          ))}
        </ul>
      ) : null}
      {file === state.file
        ? <RawFile key={file} file={file} text={state.text} error={state.readerError} />
        : <OtherFile key={file} r={r} file={file} />}
    </>
  )
}

function RawFile({ file, text, error }: { file: string; text: string | null; error: string }) {
  if (error) return <div>{file ? <Path>{file}</Path> : null}<Refusal>{error}</Refusal></div>
  return (
    <ReadText text={text}>{(shown) => (
      <>
        <div className="flex items-center justify-between gap-2"><Path>{file || "No file"}</Path><CopyButton key={shown} text={shown} /></div>
        <CodeView testId="raw-text" text={shown} file={file} />
      </>
    )}</ReadText>
  )
}

function OtherFile({ r, file }: { r: SkillReaderTarget; file: string }) {
  const { generation } = usePanel()
  const [read, setRead] = React.useState<{ text: string | null; error: string }>({ text: null, error: "" })
  const { pack, skill, studioKey, relativePath } = r
  React.useEffect(() => {
    let shown = true
    request("packdeck.read", { pack, skill, studioKey, ...(relativePath ? { relativePath } : {}), file }).then(
      (answer) => { if (shown) setRead({ text: typeof answer?.text === "string" ? answer.text : "", error: "" }) },
      (error: unknown) => { if (shown) setRead({ text: null, error: (error as Error)?.message || String(error) }) },
    )
    return () => { shown = false }
  }, [pack, skill, studioKey, relativePath, file, generation])
  return <RawFile file={file} text={read.text} error={read.error} />
}
