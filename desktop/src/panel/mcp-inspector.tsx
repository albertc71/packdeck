// A tool server's panel: what it runs or connects to, a yes for exactly that, then its folded parts. Opening it never
// starts or contacts the server, and hidden values stay hidden in everything it shows.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CopyIcon, ShieldAlertIcon } from "@/components/icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"

import { secretAdvice } from "./health-details"
import { SMALL } from "./home-parts"
import { canAddMcpToProfile, canApproveMcp, canDenyMcp, entityStateLabel, mcpCanDirectToggle, mcpIsOn, mcpTagKey, nameList } from "./hub-shared"
import { serverLine } from "./library-model"
import { buildMcpConnectionGuidance, CONNECTION_NOT_CHECKED_LABEL } from "./mcp-guidance"
import type { HarnessId, McpServerRecord } from "./model"
import { AgentsPart, Approval, Code, CopyButton, Doings, DuplicateBox, Facts, holdsMember, Missing, PanelShell, Part, Path, ProfilesPart, ReadText, RunsExactly, Said, SourcePart, StateBox, TagsPart } from "./panel-parts"
import { usePanel } from "./panel-state"
import { PanelSwitch } from "./parts"
import { CapabilityReach, reachNote } from "./reach-card"

// Quoted where a space or a hidden character would make one argument read as two.
export const shown = (word: string) => /^[^\s"'\\\p{C}]+$/u.test(word) ? word : JSON.stringify(word)

export function McpInspector({ mcpId }: { mcpId: string }) {
  const { state, mcpServers, needs, profiles, labels, actions } = usePanel()
  const revealSettings = React.useCallback((node: HTMLDivElement | null) => {
    if (state.reader?.kind === "mcp" && state.reader.section === "config") node?.closest("section")?.scrollIntoView?.({ block: "start" })
  }, [state.reader])
  const secret = needs.flatMap((need) => need.kind === "secret" ? need.servers : []).find((server) => server.id === mcpId)
  const mcp = state.data ? (mcpServers.find((item) => item.id === mcpId) ?? null) : (state.mcpRead?.mcp ?? null)
  if (!mcp) return <Missing name="Tool server not found" what="tool server" />

  const library = mcp.sourceKind === "library"
  const on = mcpIsOn(mcp)
  const canToggle = mcpCanDirectToggle(mcp)
  const reach = state.mcpRead?.mcp.reach
  const runs = mcp.url ? <RunsExactly what="It connects to exactly this address" text={mcp.url} />
    : mcp.command ? <RunsExactly what="It runs exactly this" text={[mcp.command, ...(mcp.args ?? [])].map(shown).join(" ")} />
    : <Said>Packdeck found no command or address here. Read its settings below to see all of it.</Said>
  return (
    <PanelShell name={mcp.name}>
      <Said>{serverLine(mcp)}.</Said>
      {library ? <ServerApproval mcp={mcp}>{runs}</ServerApproval> : (
        <>
          <StateBox title={on ? "On" : "Off"} testId="mcp-state" detail={mcp.stashed ? "Packdeck keeps its settings and puts them back when you switch it on." : mcp.readOnlyReason ? `Read-only: ${mcp.readOnlyReason}` : undefined}>
            <PanelSwitch checked={on} focusKey="panel-switch" label={`Switch tool server ${mcp.name}`} disabled={state.busy || !canToggle} onChange={() => actions.toggleMcp(mcp.id, !on)} />
          </StateBox>
          {runs}
          {!mcp.stashed ? (
            <Doings>
              <Button type="button" variant="outline" className={SMALL} data-testid="mcp-copy-open" data-focus-key="mcp-copy-open" disabled={state.busy} onClick={() => actions.openCopyMcp({ id: mcp.id, name: mcp.name })}>
                <CopyIcon data-icon="inline-start" />Copy to another agent
              </Button>
            </Doings>
          ) : null}
        </>
      )}
      <DuplicateBox duplicate={mcp.duplicateStatus} fixable={false} />
      <AgentsPart note={mcp.loadedBy?.length ? `Loaded by ${mcp.loadedBy.join(", ")}` : undefined} lines={mcp.states.map((s) => ({
        harness: s.harness, on, text: [entityStateLabel(s.status), library ? "" : s.detail].filter(Boolean).join(" · "),
        label: `Toggle ${mcp.name} for ${labels[s.harness] ?? s.harness}`,
        // One settings entry can serve several agents, and only its own switch turns that entry off.
        onToggle: s.canToggle && canToggle && mcp.states.length === 1 ? () => actions.toggleMcp(mcp.id, !on) : null,
        fixed: library ? "Runs with your profiles once you allow it" : canToggle ? "The switch above turns it on or off for these agents together" : undefined,
      }))} />
      <ProfilesPart lines={profiles.map((profile) => holdsMember(profile, mcp.packId, (m) => m.kind === "mcp" && (m.memberId ? m.memberId === mcp.id : m.packId === mcp.packId && m.memberName === mcp.name))
        ? { profile, holds: true }
        : canAddMcpToProfile(mcp, profile)
          ? { profile, holds: false, add: () => actions.addEntityToProfile(profile.name, mcp.packId, "mcp", mcp.id, mcp.name), focusKey: `mcp-add-profile:${mcp.id}:${profile.name}` }
          : { profile, holds: false })} />
      <Part id="says" title="Read its settings">
        <div ref={revealSettings} data-testid={state.mcpRead ? "mcp-config" : undefined} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2.5">
          {secret ? (
            <Alert variant="warning">
              <ShieldAlertIcon />
              <AlertDescription className="[overflow-wrap:anywhere]">{nameList(secret.fields)} {secret.fields.length === 1 ? "is" : "are"} written out in {secret.file}. {secretAdvice(secret.fields.length)}</AlertDescription>
            </Alert>
          ) : null}
          <ReadText text={state.mcpRead?.content} error={state.readerError}>{(content) => (
            <>
              <div className="flex items-center justify-between gap-2"><span>Hidden values stay hidden here.</span><CopyButton key={content} text={content} /></div>
              <Code>{content}</Code>
            </>
          )}</ReadText>
        </div>
        <Facts rows={[
          ["Environment values it gets", mcp.envKeys?.length ? <Hidden key="env" names={mcp.envKeys} values={mcp.env} /> : null],
          ["Headers it sends", mcp.headerKeys?.length ? <Hidden key="headers" names={mcp.headerKeys} values={mcp.headers} /> : null],
        ]} />
        {mcp.writes ? Object.entries(mcp.writes).map(([agent, entry]) => (
          <div key={agent} className="grid grid-cols-[minmax(0,1fr)] gap-1.5"><h4>{`What ${labels[agent] ?? agent} gets`}</h4><Code>{JSON.stringify(entry, null, 2)}</Code></div>
        )) : null}
      </Part>
      <Part id="connect" title="Check it in your agent" note="Not checked"><Connection mcp={mcp} /></Part>
      {reach ? <Part id="check" title="Safety check" note={reachNote(reach)}><CapabilityReach reach={reach} scope="This check reads the server's settings, not the server or its tools." /></Part> : null}
      <TagsPart tagKey={mcpTagKey(mcpId)} />
      <SourcePart packId={mcp.packId}>
        <Facts rows={[
          ["File", <Path key="file">{mcp.sourceFile}</Path>],
          ["Declared inside", mcp.declaredIn ? <Path key="in">{mcp.declaredIn}</Path> : null],
          ["Your yes covers this exact fingerprint (SHA-256)", mcp.approvalHash ? <span key="hash" className="grid gap-1.5"><Path testId="mcp-approval-hash">{mcp.approvalHash}</Path><CopyButton key={mcp.approvalHash} label="Copy fingerprint" text={mcp.approvalHash} /></span> : null],
          ["Files it covers", mcp.files?.length ? <Path key="files">{mcp.files.join(", ")}</Path> : null],
          ["Fingerprint of its settings (SHA-256)", <Path key="sha">{mcp.sha256}</Path>],
          ["Kind", mcp.transport],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}

function ServerApproval({ mcp, children }: { mcp: McpServerRecord; children: React.ReactNode }) {
  const { state, labels, actions } = usePanel()
  const id = mcp.partId ?? mcp.id
  const warnings = [
    mcp.activeIn?.length ? `Still on in ${mcp.activeIn.join(", ")}.` : "",
    mcp.nativePlugins?.length ? `Also installed as its own plugin (${mcp.nativePlugins.map((n) => `${labels[n.agent] ?? n.agent}: ${n.pluginId}`).join(", ")}), which runs without this yes.` : "",
  ].filter(Boolean)
  return (
    <Approval
      kind="mcp" part={mcp} activeIn={mcp.activeInProfiles ?? []} canAllow={canApproveMcp(mcp, false)} canTakeBack={canDenyMcp(mcp, false)}
      onAllow={() => { if (canApproveMcp(mcp, state.busy)) actions.approveMcpPart(id, mcp.approvalHash!, mcp.name) }}
      onTakeBack={() => { if (canDenyMcp(mcp, state.busy)) actions.denyMcpPart(id, mcp.name) }}
    >
      {warnings.map((text) => <p key={text} className="mt-2 text-[13px] text-warning-foreground [overflow-wrap:anywhere]">{text}</p>)}
      {children}
    </Approval>
  )
}

function Hidden({ names, values }: { names: string[]; values?: Record<string, string> }) {
  return <ul className="grid gap-0.5">{names.map((name) => <li key={name} className="font-mono text-xs">{name} <span className="text-muted-foreground">{values?.[name] ?? "(value hidden)"}</span></li>)}</ul>
}

// Packdeck cannot see whether an agent really reached the server, so this says where to look, and never guesses.
function Connection({ mcp }: { mcp: McpServerRecord }) {
  const { state, mcpServers, labels } = usePanel()
  const [picked, setPicked] = React.useState<string | null>(state.hubTab === "mcp" && state.filters.agent !== "all" ? state.filters.agent : null)
  const agent = mcp.harnesses.includes(picked as HarnessId) ? (picked as HarnessId) : mcp.harnesses[0] ?? "custom"
  const guide = buildMcpConnectionGuidance(mcp, agent, state.data ? mcpServers : undefined, labels)
  return (
    <div data-testid="mcp-check-in-agent" className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <p>Packdeck never starts or contacts a tool server, so only your agent can say whether it connects.</p>
      {mcp.harnesses.length > 1 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Select agent for connection guidance">
          {mcp.harnesses.map((h) => (
            <Button key={h} variant={agent === h ? "secondary" : "outline"} className={SMALL} aria-pressed={agent === h} data-focus-key={`mcp-guidance-agent:${h}`} onClick={() => setPicked(h)}>
              <HarnessIcon harness={h} />{labels[h] ?? h}
            </Button>
          ))}
        </div>
      ) : <span data-testid="mcp-guidance-agent-badge" className="flex items-center gap-1.5 text-foreground"><HarnessIcon harness={agent} className="size-4" />{labels[agent] ?? agent}</span>}
      <Facts rows={[
        ["Where it is set up", <Told key="scope" label={guide.scope.label}>{guide.scope.detail}</Told>, "mcp-config-scope"],
        ["Its state there", <Told key="state" label={guide.configState.label}>{guide.configState.detail}</Told>, "mcp-config-state"],
        ["Live connection", CONNECTION_NOT_CHECKED_LABEL, "mcp-connection-status"],
      ]} />
      <div data-testid={guide.supported ? "mcp-guidance-steps" : "mcp-unsupported-limit"} className="grid gap-1">
        <h4 className="font-medium text-foreground">{guide.headline}</h4>
        {guide.supported ? <ol className="grid list-decimal gap-1 pl-4">{guide.steps.map((step) => <li key={step}>{step}</li>)}</ol> : <p>{guide.steps[0]}</p>}
      </div>
      <p>{guide.clientLimitNote}</p>
      {guide.cliListNote ? <p data-testid="mcp-cli-list-note">{guide.cliListNote}</p> : null}
      {guide.sameNameSources.length > 0 ? (
        <div data-testid="mcp-same-name-sources" className="grid gap-1.5">
          <h4 className="font-medium text-foreground">{`Same-name sources (${guide.sameNameSources.length})`}</h4>
          <ul className="grid gap-1.5">
            {guide.sameNameSources.map((other) => (
              <li key={other.id}><span className="text-foreground">{`${other.agents.map((h) => labels[h] ?? h).join(", ")} · ${other.scopeLabel}`}</span> · {other.configStateLabel}<br /><Path>{other.relativePath}</Path></li>
            ))}
          </ul>
        </div>
      ) : null}
      <div data-testid="mcp-transport-guidance" className="grid gap-1">
        <h4 className="font-medium text-foreground">{guide.transportGuidance.label}</h4>
        <p>{guide.transportGuidance.guidance}</p>
      </div>
      <div data-testid="mcp-help-topics" className="grid gap-1">
        <h4 className="font-medium text-foreground">If something goes wrong</h4>
        <p>These are reading tips. Nothing here is checked or saved.</p>
        {guide.helpTopics.map((topic) => (
          <details key={topic.id} data-testid={`mcp-help-topic:${topic.id}`}>
            <summary className="cursor-pointer rounded-sm py-1 text-foreground">{topic.title}</summary>
            <p>{topic.summary}</p>
            <ul className="mt-1 grid list-disc gap-1 pl-4">{topic.steps.map((step) => <li key={step}>{step}</li>)}</ul>
          </details>
        ))}
      </div>
    </div>
  )
}

const Told = ({ label, children }: { label: string; children: React.ReactNode }) => <>{label}<span className="block text-muted-foreground">{children}</span></>
