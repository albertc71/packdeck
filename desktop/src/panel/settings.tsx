// Settings: switching, the agents Packdeck reaches, diagnostics and restoring agent settings.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { PACKDECK_TOOLS_ID, type BuiltinPackStatus } from "../../../src/builtin-pack-contract"
import { CREW_ID, CREW_LABEL, CREW_LIMITS, CREW_UNKNOWN } from "../../../src/crew-reader-contract"
import { EDGE } from "./home-parts"
import { harnessCapabilities, isUpdatablePack } from "./hub-shared"
import { agentName } from "../../../src/harness-registry"
import { packTitle, request, type CliShimStatus, type TrayKeep } from "./model"
import { usePanel, type Route, type SignIn } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

function Setting({ title, detail, children }: { title: string; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3.5 px-3.5 py-3 not-first:border-t">
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="font-semibold">{title}</b>
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </div>
  )
}

const message = (error: unknown) => (error as Error)?.message || String(error)
// The engine's route note tells a terminal user which command signs in; here the row's own Connect button does.
const connectNote = (note: string) => note.replace(/; run packdeck account connect \w+$/, "; press Connect")

// Which way each agent's AI work can go and the sign-in behind it. Codex and Grok Build sign in to Packdeck here: the
// link or device code is shown as text to open in your own browser, as the panel opens no page itself. Claude Code
// and Antigravity use their installed program's own sign-in. The routes are checked again each time Settings opens.
function AiConnections() {
  const { state, set, keep, run, actions } = usePanel()
  const signIn = state.signIn
  const [address, setAddress] = React.useState("")
  React.useLayoutEffect(() => {
    if (!state.focusConnections) return
    const section = document.getElementById("ai-connections")
    const advanced = section?.closest("details")
    if (advanced) advanced.open = true
    section?.focus()
    section?.scrollIntoView?.({ block: "start" })
    keep({ focusConnections: false })
  }, [state.focusConnections, keep])
  React.useEffect(() => { void actions.loadRoutes(true) }, [])
  React.useEffect(() => { setAddress("") }, [signIn?.session])
  const copy = async (text: string, said: string) => {
    try { await navigator.clipboard.writeText(text); set({ notice: said }) } catch (error) { set({ error: message(error) }) }
  }
  const disconnect = (route: string) => void run(async () => {
    await request("packdeck.account.disconnect", { id: route })
    void actions.loadRoutes(true)
  }, "Disconnecting account")
  // A route note already says when a program is not found, or Claude Code is not signed in, and where to sign in.
  const program = (r: Route) => {
    if (r.state !== "ready") return null
    if (r.route === "antigravity") return "Found; whether it is signed in shows when you Send"
    return r.route === "claude-code" ? `Found and signed in${r.account ? ` as ${r.account}` : ""}` : null
  }

  const routes = state.routes
  const busy = state.busy || Boolean(signIn)
  return (
    <section id="ai-connections" aria-label="AI connections" tabIndex={-1} className="flex scroll-mt-4 flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-brand">
      <Cap>AI connections</Cap>
      <Card size="sm" className="py-0">
        <Table>
          <TableBody>
            <TableRow className="hover:bg-transparent">
              <TableCell className="px-3"><b className="font-semibold">Copy and paste</b></TableCell>
              <TableCell className="px-3"><Badge variant="success">ready</Badge></TableCell>
              <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">Copy the request and paste the reply back. Works without signing in.</TableCell>
              <TableCell className="px-3" />
            </TableRow>
            {routes === null && !state.routesError ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="px-3 text-xs text-muted-foreground" role="status">Checking subscription routes…</TableCell>
              </TableRow>
            ) : null}
            {(routes ?? []).map((r) => {
              const packdeckSignIn = r.route === "codex" || r.route === "grok"
              const found = packdeckSignIn ? null : program(r)
              return (
                <TableRow key={r.agent} aria-label={r.label} className="hover:bg-transparent">
                  <TableCell className="px-3 align-top"><b className="font-semibold">{r.label}</b></TableCell>
                  <TableCell className="px-3 align-top"><Badge variant={r.state === "ready" ? "success" : "secondary"}>{r.state}</Badge></TableCell>
                  <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">
                    {found ? <div className="font-medium text-foreground">{found}</div> : null}
                    <div>{[packdeckSignIn ? r.account : null, r.model, packdeckSignIn ? connectNote(r.note) : r.note].filter(Boolean).join(" · ")}</div>
                  </TableCell>
                  <TableCell className="px-3 text-right align-top">
                    {packdeckSignIn ? (r.state === "ready"
                      ? <Button variant="outline" size="xs" disabled={busy} onClick={() => disconnect(r.route)}>Disconnect</Button>
                      : <Button variant="outline" size="xs" disabled={busy} onClick={() => void actions.connect(r.route, r.label)}>Connect</Button>) : null}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
        {signIn ? <SignInSteps signIn={signIn} address={address} onAddress={setAddress} onPaste={() => actions.pasteSignIn(address)} onCopy={copy} onCancel={actions.cancelSignIn} /> : null}
        {state.routesError ? <p className="px-3 pb-2.5 text-xs text-destructive-foreground">{state.routesError}</p> : null}
      </Card>
    </section>
  )
}

// The sign-in's link or device code as text with Copy buttons; the browser's address is pasted back only when the
// return address could not be used or the sign-in asks for it.
function SignInSteps({ signIn, address, onAddress, onPaste, onCopy, onCancel }: {
  signIn: SignIn; address: string; onAddress: (value: string) => void; onPaste: () => void; onCopy: (text: string, said: string) => void; onCancel: () => void
}) {
  const event = signIn.event
  if (!event) return <div role="group" aria-label={`${signIn.label} sign-in`} className="border-t px-3.5 py-3 text-xs text-muted-foreground">{`Starting the ${signIn.label} sign-in…`}</div>
  return (
    <div role="group" aria-label={`${signIn.label} sign-in`} className="flex flex-col gap-2 border-t px-3.5 py-3 text-xs">
      {event.event === "device-code" ? (
        <>
          <span>{`Open this address in your browser and enter the code. The code works for ${Math.max(1, Math.round(event.expiresIn / 60))} minutes.`}</span>
          <span aria-label="Device code" className="font-mono text-lg font-semibold tracking-widest">{event.code}</span>
        </>
      ) : <span>Open this address in your browser and sign in. Packdeck saves the sign-in when the browser comes back to it.</span>}
      <span aria-label="Sign-in address" className="font-mono text-[11px] break-all text-muted-foreground">{event.url}</span>
      <div className="flex flex-wrap gap-2">
        {event.event === "device-code" ? <Button size="xs" onClick={() => onCopy(event.code, "Copied the code.")}>Copy code</Button> : null}
        <Button size="xs" variant="outline" onClick={() => onCopy(event.url, "Copied the sign-in address. Open it in your browser.")}>Copy link</Button>
        <Button size="xs" variant="outline" disabled={signIn.cancelling} onClick={onCancel}>{signIn.cancelling ? "Cancelling…" : "Cancel"}</Button>
      </div>
      {event.event === "link" && (event.paste || signIn.portBusy) ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); onPaste() }}>
          <Input aria-label="Address the browser ended on" placeholder="Paste the address your browser ended on" className="h-7 flex-[1_1_260px] text-xs" value={address} onChange={(e) => onAddress(e.target.value)} />
          <Button type="submit" size="xs" disabled={!address.trim()}>Finish sign-in</Button>
        </form>
      ) : null}
    </div>
  )
}

function KeepInTray() {
  const { state, set } = usePanel()
  const bridge = window.packdeckTray
  const [keep, setKeep] = React.useState<TrayKeep | null>(null)
  React.useEffect(() => {
    let active = true
    void bridge?.keep().then((next) => { if (active) setKeep(next) }, (error) => { if (active) set({ error: message(error) }) })
    return () => { active = false }
  }, [bridge])
  if (!bridge) return null
  const change = (on: boolean) => void bridge.setKeep(on).then((next) => { setKeep(next); set({ error: "" }) }, (error) => set({ error: message(error) }))
  return (
    <Setting
      title="Keep Packdeck in the tray"
      detail={keep?.available === false
        ? "Packdeck could not add its tray icon on this computer, so closing the window still quits it."
        : "After you close the window, switch profiles from the tray (the menu bar on a Mac). A profile you confirmed before switches at once; a new or changed one, or one with hooks or tool servers, opens its preview. Quit Packdeck from the tray to stop it. If your desktop shows no tray icons, leave this off."}
    >
      <PanelSwitch checked={keep?.on === true} label="Keep Packdeck in the tray" disabled={!keep?.available || state.unchecked} onChange={() => change(!keep?.on)} />
    </Setting>
  )
}

function CalmRow({ title, detail, testId, children }: { title: string; detail: string; testId?: string; children: React.ReactNode }) {
  return (
    <div data-testid={testId} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-0.5">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm font-medium text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>
      </div>
      <div className="flex shrink-0 items-center gap-2.5">{children}</div>
    </div>
  )
}

function CommandLineTool() {
  const { state, set, run, actions } = usePanel()
  const bridge = window.packdeckCliShim
  const [status, setStatus] = React.useState<CliShimStatus | null>(null)
  const [working, setWorking] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    if (!bridge) return
    let active = true
    void bridge.status().then(
      (next) => { if (active) setStatus(next) },
      (err) => { if (active) setError(message(err)) },
    )
    return () => { active = false }
  }, [bridge])

  const apply = (action: "install" | "remove") => {
    if (!bridge) return
    setWorking(true)
    setError("")
    void (action === "install" ? bridge.install() : bridge.remove()).then(
      (next) => {
        setStatus(next)
        setWorking(false)
        set({ notice: action === "install" ? `Installed packdeck at ${next.shimPath}` : `Removed packdeck from ${next.shimPath}` })
      },
      (err) => {
        setError(message(err))
        setWorking(false)
        void bridge.status().then((next) => setStatus(next), () => undefined)
      },
    )
  }
  const copyHint = async (hint: string) => {
    try { await navigator.clipboard.writeText(hint); set({ notice: "Copied the PATH line." }) }
    catch (err) { setError(message(err)) }
  }

  const shimTone = (() => {
    if (!status) return { className: "text-muted-foreground", label: "Checking…" }
    if (status.state === "installed") return { className: "text-success-foreground", label: "Installed" }
    if (status.state === "installed-stale") return { className: "text-warning-foreground", label: "Update needed" }
    if (status.state === "modified" || status.state === "conflict") return { className: "text-warning-foreground", label: "Blocked" }
    return { className: "text-muted-foreground", label: "Not installed" }
  })()
  const shimDetail = status?.shimPath
    ? `Per-user command for terminals and built-in skills without Node.js. Path: ${status.shimPath}`
    : "Per-user packdeck command for terminals and built-in skills without Node.js."

  const agentTools: BuiltinPackStatus = state.data?.agentTools ?? (() => {
    const existing = state.data?.packs.find((pack) => pack.id === PACKDECK_TOOLS_ID)
    return existing
      ? { id: PACKDECK_TOOLS_ID, state: "installed", installedVersion: existing.version ?? null, shippedVersion: existing.version ?? "", skills: existing.skills.map((s) => s.name) }
      : { id: PACKDECK_TOOLS_ID, state: "not-installed", installedVersion: null, shippedVersion: "", skills: ["packdeck-build", "packdeck-change"] }
  })()
  const installOrUpdateTools = () => {
    const actionLabel = agentTools.state === "update-available"
      ? "Updating Agent tools pack"
      : agentTools.state === "files-missing"
        ? "Restoring Agent tools pack files"
        : "Installing Agent tools pack"
    void run(async () => {
      const pack = await request("packdeck.add", { source: PACKDECK_TOOLS_ID, folders: [] })
      const text = pack?.updated
        ? "Updated Agent tools pack in your library."
        : "Installed Agent tools pack in your library. Add it to a profile to share it with your agents."
      return { effects: [text] }
    }, actionLabel)
  }

  return (
    <section className="flex flex-col gap-4" data-testid="settings-cli-shim">
      <h3 className="text-[13px] font-medium text-muted-foreground">Command line</h3>
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <CalmRow
            testId="settings-agent-tools"
            title="Agent tools pack"
            detail="Lets coding agents stage drafts and changes for your review."
          >
            {agentTools.state === "installed" ? (
              <>
                <span data-testid="agent-tools-status" className="text-xs font-medium text-success-foreground">Installed</span>
                <Button variant="outline" size="sm" disabled={state.busy} onClick={() => actions.showPack(PACKDECK_TOOLS_ID)}>
                  Show in Library
                </Button>
              </>
            ) : agentTools.state === "update-available" ? (
              <>
                <span data-testid="agent-tools-status" className="text-xs font-medium text-warning-foreground">Update available</span>
                <Button variant="brand" size="sm" disabled={state.busy} onClick={installOrUpdateTools}>
                  Update
                </Button>
              </>
            ) : agentTools.state === "files-missing" ? (
              <>
                <span data-testid="agent-tools-status" className="text-xs font-medium text-warning-foreground">Files missing</span>
                <Button variant="brand" size="sm" disabled={state.busy} onClick={installOrUpdateTools}>
                  Restore files
                </Button>
              </>
            ) : agentTools.state === "problem" ? (
              <span data-testid="agent-tools-status" className="text-xs font-medium text-warning-foreground">Blocked</span>
            ) : (
              <Button variant="brand" size="sm" disabled={state.busy || state.unchecked} onClick={installOrUpdateTools}>
                Install
              </Button>
            )}
          </CalmRow>
          {agentTools.message ? (
            <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="agent-tools-message">{agentTools.message}</p>
          ) : null}
        </div>
        {bridge ? (
          <div className="flex flex-col gap-2">
            <CalmRow title="packdeck command" detail={shimDetail}>
              <span data-testid="cli-shim-badge" className={`text-xs font-medium ${shimTone.className}`}>{shimTone.label}</span>
              {status?.canInstall ? (
                <Button variant="outline" size="sm" disabled={working} onClick={() => apply("install")}>
                  {status.state === "installed-stale" ? "Update command" : "Install command"}
                </Button>
              ) : null}
              {status?.canRemove ? (
                <Button variant="outline" size="sm" disabled={working} onClick={() => apply("remove")}>
                  Remove command
                </Button>
              ) : null}
            </CalmRow>
            {status?.message ? (
              <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]" data-testid="cli-shim-message">{status.message}</p>
            ) : null}
            {status?.pathHint ? (
              <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="cli-shim-path-hint">
                <span className="text-muted-foreground">Add this folder to your shell PATH:</span>
                <code className="min-w-0 flex-1 rounded bg-muted px-2 py-1 font-mono text-[11px] [overflow-wrap:anywhere]">{status.pathHint}</code>
                <Button variant="outline" size="xs" onClick={() => void copyHint(status.pathHint!)}>Copy</Button>
              </div>
            ) : null}
            {status && status.platform === "win32" && status.state === "installed" && status.addedToUserPath && status.inPath ? (
              <p className="text-xs text-muted-foreground">Added to your Windows user PATH. New terminals are sure to find it once you sign in to Windows again. Remove command undoes this entry.</p>
            ) : null}
            {error ? (
              <p className="text-xs text-destructive-foreground [overflow-wrap:anywhere]" role="alert" data-testid="cli-shim-error">{error}</p>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  )
}

function PackUpdates() {
  const { state, run, actions } = usePanel()
  const enabled = state.data?.packUpdates === "on"
  const [id, choose] = React.useState("")
  const packs = (state.data?.packs ?? []).filter(isUpdatablePack)
  const selected = packs.find((pack) => pack.id === id)
  return (
    <section className="flex flex-col gap-2">
      <Cap>Pack updates</Cap>
      <Card size="sm" className="gap-0 py-0">
        <Setting title="Allow pack updates" detail="Fetch from the original link or folder only when you press Update or run the update command. Switching profiles never checks for updates.">
          <PanelSwitch label="Allow pack updates" checked={enabled} disabled={state.busy} onChange={() => void run(() => request("packdeck.setting.packUpdates", { enabled: !enabled }), "Saving setting")} />
        </Setting>
        {enabled && <div className="flex flex-col gap-2 border-t px-3.5 py-3">
          {packs.length ? <>
            <div className="flex items-center gap-2">
              <NativeSelect className="min-w-0 flex-1" size="sm" aria-label="Pack to update" value={selected?.id ?? ""} disabled={state.busy} onChange={(e) => choose(e.target.value)}>
                <NativeSelectOption value="">Choose a pack</NativeSelectOption>
                {packs.map((pack) => <NativeSelectOption key={pack.id} value={pack.id}>{pack.id}</NativeSelectOption>)}
              </NativeSelect>
              <Button size="sm" disabled={state.busy || !selected} onClick={() => selected && actions.updatePack(selected.id, packTitle(selected))}>Update</Button>
            </div>
            {selected && <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{selected.source}{selected.commit && ` · ${selected.commit.slice(0, 12)}`}</span>}
          </> : <span className="text-xs text-muted-foreground">Add a pack from a link or folder to update it here.</span>}
        </div>}
      </Card>
    </section>
  )
}

export function Settings() {
  const { state, set, keep, run, agents, actions } = usePanel()
  const busy = state.busy
  const takeover = state.data?.singleSkillSwitch === "on"
  const batchLibrary = state.data?.batchLibrarySwitch !== "off"
  const typedName = state.data?.agentDraftSave === "typed-name"
  const withdrawFirst = state.data?.withdrawBeforeRemoval !== "off"
  const packageRunners = state.data?.packageRunners === "on"
  const askPanel = state.data?.askPanel === "studio" ? "studio" : "dock"
  const livePlace = state.data?.liveReply === "tab" ? "tab" : "thread"
  const loadoutView = state.data?.loadoutView === "on"
  const grokDedupeMode = state.data?.grokDedupeMode === "disable-compat" ? "disable-compat" : "smart-omission"
  const customRoots = state.data?.customSkillRoots ?? []
  const crew = state.data?.crew
  const crewStatus = crew?.state === "unknown" ? CREW_UNKNOWN : crew?.state === "off" ? "Infinitary's switch is off" : crew?.state === "on" ? "Badges on" : "Badges off in Plugins"
  const [advanced, setAdvanced] = React.useState(false)
  React.useEffect(() => { if (state.focusConnections) setAdvanced(true) }, [state.focusConnections])
  const [zoom, setZoom] = React.useState(1)
  React.useEffect(() => {
    const bridge = window.packdeckZoom
    if (!bridge) return
    void bridge.get().then((factor) => setZoom(factor)).catch(() => undefined)
    return bridge.onChange((factor) => setZoom(factor))
  }, [])
  const changeZoom = (action: "in" | "out" | "reset") => {
    void window.packdeckZoom?.set(action).then((factor) => setZoom(factor))
  }
  const zoomPct = Math.round(zoom * 100)
  const fingerprintSeq = React.useRef(0)
  const [fingerprintBusy, setFingerprintBusy] = React.useState(false)
  React.useEffect(() => {
    if (!busy) return
    fingerprintSeq.current++
    setFingerprintBusy(false)
  }, [busy])
  React.useEffect(() => () => { fingerprintSeq.current++ }, [])
  const agentsPanel = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    if (!state.focusAgents) return
    agentsPanel.current?.focus()
    agentsPanel.current?.scrollIntoView?.({ block: "start" })
    keep({ focusAgents: false })
  }, [state.focusAgents, keep])
  return (
    <div key="settings" className={`settings min-h-0 flex-1 overflow-auto pt-1 pb-5 ${EDGE}`}>
      <div className="flex max-w-[720px] flex-col gap-[18px] pt-3.5">
        <h2 className="text-sm font-semibold">Basic</h2>
        <section className="flex flex-col gap-2">
          <Cap>Display</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Show details" detail="Show tags and sources on every row in the Library, and a count on every type.">
              <PanelSwitch checked={state.showDetails} label="Show details" disabled={state.unchecked} onChange={() => actions.setShowDetails(!state.showDetails)} />
            </Setting>
            <Setting title="Talk panel" detail="Where Ask Packdeck opens when you press Ctrl+J: docked beside every view, or as a thread in Create.">
              <NativeSelect aria-label="Talk panel" size="sm" value={askPanel} disabled={busy} onChange={(e) => { const place = e.target.value; void run(() => request("packdeck.setting.askPanel", { place }), "Saving setting") }}>
                <NativeSelectOption value="dock">Dock beside every view</NativeSelectOption>
                <NativeSelectOption value="studio">Thread in Create</NativeSelectOption>
              </NativeSelect>
            </Setting>
            <Setting title="Loadout view" detail="Show the read-only Loadout tab in the sidebar and command palette to inspect active items, overlap winners and context cost.">
              <PanelSwitch checked={loadoutView} label="Loadout view" disabled={busy} onChange={() => void run(() => request("packdeck.setting.loadoutView", { enabled: !loadoutView }), "Saving setting")} />
            </Setting>
            <KeepInTray />
            <Setting title="Zoom" detail="Use Ctrl + or Ctrl − to zoom. Press Ctrl 0 to reset.">
              <Button variant="outline" size="sm" aria-label="Zoom out" disabled={!window.packdeckZoom || zoomPct <= 75} onClick={() => changeZoom("out")}>-</Button>
              <Button variant="outline" size="sm" aria-label="Reset zoom" disabled={!window.packdeckZoom} onClick={() => changeZoom("reset")} className="min-w-[54px] font-mono text-xs">{`${zoomPct}%`}</Button>
              <Button variant="outline" size="sm" aria-label="Zoom in" disabled={!window.packdeckZoom || zoomPct >= 150} onClick={() => changeZoom("in")}>+</Button>
            </Setting>
          </Card>
        </section>
        <PackUpdates />
        <section className="flex flex-col gap-1">
          <h3 className="text-sm font-semibold">Pack safety</h3>
          <div className="flex items-center gap-3 px-0.5 py-1.5">
            <div className="min-w-0 flex-1">
              <p className="font-medium">Automatic AI safety check</p>
              <p className="text-xs text-muted-foreground">Logs and sends screened skill files to connected Codex or Grok when importing or reviewing an update. Never approves code.</p>
            </div>
            <PanelSwitch label="Automatic AI safety check" checked={state.data?.automaticSafety === "on"} disabled={busy || !state.data} onChange={() => void run(() => request("packdeck.setting.automaticSafety", { enabled: state.data?.automaticSafety !== "on" }), "Saving setting")} />
          </div>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Custom skill folders</Cap>
          <Card size="sm" className="gap-0 py-0">
            <form
              className="flex flex-wrap items-center gap-2 px-3.5 py-3"
              onSubmit={(e) => {
                e.preventDefault()
                const folder = state.customRootInput.trim()
                if (!folder) return
                void run(async () => {
                  await request("packdeck.customRoot.add", { path: folder })
                  set({ customRootInput: "" })
                }, "Adding custom skill folder")
              }}
            >
              <Input
                id="input-custom-root"
                className="flex-[1_1_240px]"
                placeholder="Path to extra skill folder"
                aria-label="Path to extra skill folder"
                value={state.customRootInput}
                onChange={(e) => set({ customRootInput: e.target.value })}
              />
              {window.packdeckPickDirectory ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void window.packdeckPickDirectory?.().then((folder) => { if (folder) set({ customRootInput: folder }) }).catch((error) => set({ error: message(error) }))}
                >
                  Browse folder
                </Button>
              ) : null}
              <Button type="submit" variant="outline" size="sm" disabled={busy || !state.customRootInput.trim()}>
                Add folder
              </Button>
            </form>
            {customRoots.map((root) => (
              <div key={root.id} className="flex items-center gap-3 border-t px-3.5 py-2.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground" title={root.path}>{root.path}</span>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => void run(() => request("packdeck.customRoot.remove", { id: root.id }), "Removing custom skill folder")}
                >
                  Remove
                </Button>
              </div>
            ))}
          </Card>
        </section>
        <section ref={agentsPanel} tabIndex={-1} className="flex flex-col gap-2 outline-none" data-testid="settings-agents-panel">
          <Cap>Agents</Cap>
          <Card size="sm" className="py-0">
            <Table>
              <TableBody>
                {[...agents].sort((a, b) => Number(harnessCapabilities(b).detected) - Number(harnessCapabilities(a).detected)).map((agent) => {
                  const { id, display: name, formerly, profile, reload } = agent
                  const level = profile === "installed-settings" ? "Existing skills and installed-plugin settings" : profile === "none" ? "Installed skills" : "Full"
                  const step = reload[0].toUpperCase() + reload.slice(1)
                  const cap = harnessCapabilities(agent)
                  return <TableRow key={id} data-settings-agent={id} className="hover:bg-transparent">
                    <TableCell className="px-3 whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <HarnessIcon harness={id} />
                        <b className="font-semibold [overflow-wrap:anywhere]">{name}</b>
                        {cap.infinitary && crew && crew.state !== "hidden" ? <Badge variant="brand" className="h-4 px-1.5 py-0 text-[10px] font-normal">Infinitary</Badge> : null}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <i className={`size-1.5 rounded-full ${cap.detected ? "bg-success" : cap.closed ? "bg-warning" : "bg-muted-foreground/40"}`} />
                          {cap.detected ? "Detected" : cap.emptied ? "Its folder is empty" : cap.closed ? "Can't open its folder" : "Not detected"}
                        </span>
                        {formerly ? <span>Formerly {formerly}</span> : null}
                        {agent.command ? <span className="font-mono">· {agent.command}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell className="px-3 whitespace-normal">
                      <div className="flex flex-wrap items-center gap-1">
                        <span>{cap.mode === "native" ? "Switches through settings" : cap.mode === "mixed" ? "Switches through settings or by moving folders" : "Switches by moving folders"}</span>
                        {cap.sharesAgents ? (
                          <Badge
                            variant="outline"
                            title={cap.agentsSwitchMode === "settings" ? "Reads shared ~/.agents/skills and switches via native settings" : "Reads shared ~/.agents/skills; disabling moves the shared folder"}
                            className="font-mono text-[10.5px]"
                          >
                            .agents shared
                          </Badge>
                        ) : null}
                        <Badge variant={level === "Full" ? "success" : "secondary"}>{level}</Badge>
                      </div>
                    </TableCell>
                    <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">{step}</TableCell>
                  </TableRow>
                })}
                {crew && crew.state !== "hidden" ? <TableRow aria-label={CREW_LABEL} className="hover:bg-transparent">
                  <TableCell className="px-3 whitespace-normal"><b className="font-semibold">{CREW_LABEL}</b><p className="text-xs text-muted-foreground">{crewStatus}</p></TableCell>
                  <TableCell className="px-3"><Badge variant="secondary">Shows only</Badge></TableCell>
                  <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">Start a new task</TableCell>
                </TableRow> : null}
              </TableBody>
            </Table>
            {crew && crew.state !== "hidden" ? <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2.5">
              <label className="text-xs font-medium" htmlFor="crew-source">Infinitary crew source</label>
              <NativeSelect id="crew-source" size="sm" disabled={busy} value={crew?.source ?? "your-word"} onChange={(event) => {
                const value = event.target.value
                void run(() => request("packdeck.plugins.apply", { set: { operations: [{ op: "set", id: CREW_ID, key: "source", value }] } }), "Saving Infinitary crew source")
              }}>
                <NativeSelectOption value="your-word">Packdeck switch</NativeSelectOption>
                <NativeSelectOption value="ask-infinitary">Ask Infinitary</NativeSelectOption>
              </NativeSelect>
              <p className="w-full text-xs text-muted-foreground">Enable the badges in Plugins. Packdeck switch assumes Global instructions and skills is on. Ask Infinitary needs Infinitary open and its local command enabled. Ask Infinitary cannot answer on Windows; use Packdeck switch there.</p>
              <p className="w-full text-xs text-muted-foreground">{CREW_LIMITS}</p>
            </div> : null}
          </Card>
        </section>
        <details open={advanced} onToggle={(event) => setAdvanced(event.currentTarget.open)} className="rounded-lg border bg-card">
          <summary className="cursor-pointer px-3.5 py-3 text-sm font-semibold">Advanced</summary>
          <div className="flex flex-col gap-[18px] border-t p-3.5">
            <section className="flex flex-col gap-2">
              <Cap>Packdeck modules</Cap>
              <Button variant="outline" className="self-start" onClick={() => actions.go("plugins")}>Open Plugins and History</Button>
            </section>
        <CommandLineTool />
        <section className="flex flex-col gap-2">
          <Cap>Switching</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Single-skill plugin takeover" detail="Turn off the original plugin when a profile uses one of its skills separately.">
              <PanelSwitch checked={takeover} label="Single-skill plugin takeover" disabled={busy} onChange={() => void run(() => request("packdeck.setting", { enabled: !takeover }), "Saving setting")} />
            </Setting>
            <Setting title="Batch switch library skills" detail="Include skills from library packs when you switch several skills at once in the Library.">
              <PanelSwitch checked={batchLibrary} label="Batch switch library skills" disabled={busy} onChange={() => void run(() => request("packdeck.setting.batchLibrary", { enabled: !batchLibrary }), "Saving setting")} />
            </Setting>
            <Setting title="Take back a yes before removing a pack" detail="A set in Plugins refuses to remove a pack while a yes for its hooks or tool servers stands. Off, Apply takes the yes back as it removes the pack. Undo never gives a yes back.">
              <PanelSwitch checked={withdrawFirst} label="Take back a yes before removing a pack" disabled={busy} onChange={() => void run(() => request("packdeck.setting.withdrawBeforeRemoval", { enabled: !withdrawFirst }), "Saving setting")} />
            </Setting>
            <Setting title="Allow package runners" detail="Off by default. Allow direct, version-pinned npx, uvx, bunx, pnpm dlx and pipx run invocations in pack parts for review. Your yes binds the command and pack files, not the downloaded package or its dependencies. On Windows, npx and pnpm stay refused as .cmd batch files. Downloaders, non-opt-in runners and wrappers such as env and cmd stay refused.">
              <PanelSwitch checked={packageRunners} label="Allow package runners" disabled={busy} onChange={() => void run(() => request("packdeck.setting.packageRunners", { enabled: !packageRunners }), "Saving setting")} />
            </Setting>
            <Setting title="Save agent drafts from your terminal" detail="Allow packdeck confirm in your terminal to save an agent’s build draft after you type its name. You can always save drafts in this app.">
              <PanelSwitch checked={typedName} label="Save agent drafts from your terminal" disabled={busy} onChange={() => void run(() => request("packdeck.setting.agentDraftSave", { mode: typedName ? "app" : "typed-name" }), "Saving setting")} />
            </Setting>
            <Setting title={`${agentName("grok")} deduplication`} detail={`Choose how Packdeck prevents the ${agentName("grok")} from double-loading Claude Code, ${agentName("cursor")}, or shared .agents items.`}>
              <NativeSelect
                aria-label={`${agentName("grok")} deduplication mode`}
                size="sm"
                value={grokDedupeMode}
                disabled={busy}
                onChange={(e) => {
                  const mode = e.target.value as "smart-omission" | "disable-compat"
                  void run(() => request("packdeck.setting.grokDedupe", { mode }), `Saving ${agentName("grok")} deduplication mode`)
                }}
              >
                <NativeSelectOption value="smart-omission">Per-agent omission (default)</NativeSelectOption>
                <NativeSelectOption value="disable-compat">Skip Claude Code and desktop app folders</NativeSelectOption>
              </NativeSelect>
            </Setting>
          </Card>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Create</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Live reply" detail="Where a reply shows while an AI writes it during a Send: under its request in the thread, or in a Live tab in the sidebar.">
              <div role="radiogroup" aria-label="Live reply" className="flex gap-1.5">
                {([["thread", "In the thread"], ["tab", "In a Live tab"]] as const).map(([place, label]) => (
                  <Button key={place} role="radio" aria-checked={livePlace === place} variant={livePlace === place ? "default" : "outline"} size="sm" disabled={busy} onClick={() => livePlace === place ? undefined : void run(() => request("packdeck.setting.liveReply", { place }))}>{label}</Button>
                ))}
              </div>
            </Setting>
          </Card>
        </section>
        <AiConnections />
        <section className="flex flex-col gap-2">
          <Cap>Diagnostics</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Skill fingerprints" detail="Compare file hashes across the agents' skill folders.">
              <Button
                variant="outline"
                size="sm"
                aria-label={state.fingerprints || fingerprintBusy ? "Hide skill fingerprints" : "Inspect skill fingerprints"}
                data-focus-key="fingerprints"
                disabled={!(state.fingerprints || fingerprintBusy) && busy}
                onClick={() => {
                  if (state.fingerprints || fingerprintBusy) {
                    fingerprintSeq.current++
                    setFingerprintBusy(false)
                    set({ fingerprints: null })
                    return
                  }
                  if (busy) return
                  const seq = ++fingerprintSeq.current
                  setFingerprintBusy(true)
                  void request("packdeck.fingerprint").then(
                    (fingerprints) => {
                      if (fingerprintSeq.current !== seq) return
                      setFingerprintBusy(false)
                      set({ fingerprints })
                    },
                    (error) => {
                      if (fingerprintSeq.current !== seq) return
                      setFingerprintBusy(false)
                      set({ error: message(error) })
                    },
                  )
                }}
              >
                {state.fingerprints || fingerprintBusy ? "Hide" : "Inspect"}
              </Button>
            </Setting>
            {state.fingerprints ? (
              <pre className="fingerprints mx-3.5 mt-0 mb-3 max-h-80 overflow-auto rounded-[7px] bg-muted p-2.5 font-mono text-[11.5px] leading-normal whitespace-pre-wrap text-sidebar-foreground [overflow-wrap:anywhere]">{JSON.stringify(state.fingerprints, null, 2)}</pre>
            ) : null}
          </Card>
        </section>
          </div>
        </details>
        <section className="flex flex-col gap-2">
          <Cap>Danger zone</Cap>
          <Card size="sm" className="gap-0 py-0 ring-destructive/30">
            <Setting title="Restore agent settings" detail="Puts back what Packdeck changed in your agents. It first lists what it will act on and anything it will leave as it is. Your library stays intact.">
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => set({ restoreOpen: true })}>Restore settings</Button>
            </Setting>
          </Card>
        </section>
      </div>
    </div>
  )
}
