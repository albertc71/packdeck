// Settings: one short first page with Create (AI and agents), text size, display, tray,
// sub-pages for Agents, Packs and folders, AI connections and Advanced, and Restore agent settings.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, PlusIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { CREW_ID, CREW_LABEL, CREW_LIMITS, CREW_UNKNOWN } from "../../../src/crew-reader-contract"
import { agentName, HARNESSES } from "../../../src/harness-registry"
import { activeCreateRoute, aiConnectionAction } from "./create-rules"
import { agentReach } from "./home-model"
import { AgentStack, EDGE, MENU, MENU_ITEM, ScreenHeading } from "./home-parts"
import { harnessCapabilities, isUpdatablePack } from "./hub-shared"
import { count, request, type CliShimStatus, type TrayKeep } from "./model"
import { usePanel, type Route, type SettingsPage, type SignIn } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

const CREATE_AGENT_CHOICES = HARNESSES.filter((agent) => agent.profile !== "none")

function Setting({ title, detail, children }: { title: string; detail?: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-[56px] flex-wrap items-center gap-3.5 px-3.5 py-3 not-first:border-t">
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="text-sm font-[550] text-foreground">{title}</b>
        {detail ? <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{detail}</span> : null}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{children}</div>
    </div>
  )
}

function SubPageRow({ title, detail, summary, testId, focusKey, onOpen }: {
  title: string
  detail?: string
  summary?: string
  testId?: string
  focusKey?: string
  onOpen: () => void
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      data-focus-key={focusKey}
      onClick={onOpen}
      className="flex min-h-[56px] w-full items-center gap-3.5 px-3.5 py-3 text-left outline-none not-first:border-t hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="text-sm font-[550] text-foreground">{title}</b>
        {detail ? <span className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{detail}</span> : null}
      </div>
      {summary ? <span className="max-w-[45%] shrink-0 truncate text-[13px] text-muted-foreground">{summary}</span> : null}
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
    </button>
  )
}

function SubPageHead({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="mb-2">
      <button
        type="button"
        data-focus-key="settings-back"
        onClick={onBack}
        className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
      >
        <ChevronLeftIcon className="size-[17px]" />
        Settings
      </button>
      <ScreenHeading className="mt-2.5 text-2xl">{title}</ScreenHeading>
    </div>
  )
}

const message = (error: unknown) => (error as Error)?.message || String(error)
// The engine's route note tells a terminal user which command signs in; here the row's own Connect button does.
const connectNote = (note: string) => note.replace(/; run packdeck account connect \w+$/, "; press Connect")

// Which way each agent's AI work can go and the sign-in behind it. Codex and Grok Build sign in to Packdeck here: the
// link or device code is shown as text to open in your own browser, as the panel opens no page itself. Claude Code
// and Antigravity use their installed program's own sign-in. The routes are checked again each time this opens.
function AiConnections() {
  const { state, set, keep, run, actions } = usePanel()
  const signIn = state.signIn
  const [address, setAddress] = React.useState("")
  React.useLayoutEffect(() => {
    if (!state.focusConnections) return
    const section = document.getElementById("ai-connections")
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
  const program = (r: Route) => {
    if (r.state !== "ready") return null
    if (r.route === "antigravity") return "Found; whether it is signed in shows when you Send"
    return r.route === "claude-code" ? `Found and signed in${r.account ? ` as ${r.account}` : ""}` : null
  }

  const routes = state.routes
  const busy = state.busy || Boolean(signIn)
  return (
    <section id="ai-connections" aria-label="AI connections" tabIndex={-1} className="flex scroll-mt-4 flex-col gap-2 rounded-lg focus-visible:outline-2 focus-visible:outline-brand">
      <Card size="sm" className="rounded-[14px] py-0">
        <Table>
          <TableBody>
            <TableRow className="hover:bg-transparent">
              <TableCell className="px-3.5 py-3"><b className="text-sm font-semibold">Copy and paste</b></TableCell>
              <TableCell className="px-3 py-3"><Badge variant="success" className="text-xs">ready</Badge></TableCell>
              <TableCell className="px-3 py-3 text-[13px] whitespace-normal text-muted-foreground">Copy the request and paste the reply back. Works without signing in.</TableCell>
              <TableCell className="px-3 py-3" />
            </TableRow>
            {routes === null && !state.routesError ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={4} className="px-3.5 py-3 text-[13px] text-muted-foreground" role="status">Checking subscription routes…</TableCell>
              </TableRow>
            ) : null}
            {(routes ?? []).map((r) => {
              const packdeckSignIn = r.route === "codex" || r.route === "grok"
              const found = packdeckSignIn ? null : program(r)
              const action = aiConnectionAction(r)
              return (
                <TableRow key={r.agent} aria-label={r.label} className="hover:bg-transparent">
                  <TableCell className="px-3.5 py-3 align-top">
                    <div className="flex items-center gap-2">
                      <HarnessIcon harness={r.agent} className="size-[18px] shrink-0" />
                      <b className="text-sm font-semibold">{r.label}</b>
                    </div>
                  </TableCell>
                  <TableCell className="px-3 py-3 align-top">
                    <Badge variant={r.state === "ready" ? "success" : "secondary"} className="text-xs">{r.state}</Badge>
                  </TableCell>
                  <TableCell className="px-3 py-3 text-[13px] whitespace-normal text-muted-foreground">
                    {found ? <div className="font-medium text-foreground">{found}</div> : null}
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                      {packdeckSignIn && r.account ? <span>{r.account}</span> : null}
                      {r.model ? <span>{r.model}</span> : null}
                      {r.note ? <span>{packdeckSignIn ? connectNote(r.note) : r.note}</span> : null}
                    </div>
                  </TableCell>
                  <TableCell className="px-3.5 py-3 text-right align-top">
                    {action === "disconnect" ? (
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => disconnect(r.route)}>Disconnect</Button>
                    ) : action === "connect" ? (
                      <Button variant="outline" size="sm" disabled={busy} onClick={() => void actions.connect(r.route, r.label)}>Connect</Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
        {signIn ? <SignInSteps signIn={signIn} address={address} onAddress={setAddress} onPaste={() => actions.pasteSignIn(address)} onCopy={copy} onCancel={actions.cancelSignIn} /> : null}
        {state.routesError ? <p className="px-3.5 pb-3 text-[13px] text-destructive-foreground">{state.routesError}</p> : null}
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
  if (!event) return <div role="group" aria-label={`${signIn.label} sign-in`} className="border-t px-3.5 py-3 text-[13px] text-muted-foreground">{`Starting the ${signIn.label} sign-in…`}</div>
  return (
    <div role="group" aria-label={`${signIn.label} sign-in`} className="flex flex-col gap-2 border-t px-3.5 py-3 text-[13px]">
      {event.event === "device-code" ? (
        <>
          <span>{`Open this address in your browser and enter the code. The code works for ${Math.max(1, Math.round(event.expiresIn / 60))} minutes.`}</span>
          <span aria-label="Device code" className="font-mono text-lg font-semibold tracking-widest">{event.code}</span>
        </>
      ) : <span>Open this address in your browser and sign in. Packdeck saves the sign-in when the browser comes back to it.</span>}
      <span aria-label="Sign-in address" className="font-mono text-xs break-all text-muted-foreground">{event.url}</span>
      <div className="flex flex-wrap gap-2">
        {event.event === "device-code" ? <Button size="sm" onClick={() => onCopy(event.code, "Copied the code.")}>Copy code</Button> : null}
        <Button size="sm" variant="outline" onClick={() => onCopy(event.url, "Copied the sign-in address. Open it in your browser.")}>Copy link</Button>
        <Button size="sm" variant="outline" disabled={signIn.cancelling} onClick={onCancel}>{signIn.cancelling ? "Cancelling…" : "Cancel"}</Button>
      </div>
      {event.event === "link" && (event.paste || signIn.portBusy) ? (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); onPaste() }}>
          <Input aria-label="Address the browser ended on" placeholder="Paste the address your browser ended on" className="h-8 flex-[1_1_260px] text-[13px]" value={address} onChange={(e) => onAddress(e.target.value)} />
          <Button type="submit" size="sm" disabled={!address.trim()}>Finish sign-in</Button>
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

function CommandLineTool() {
  const { set } = usePanel()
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
  if (!bridge) return null
  const apply = (action: "install" | "remove") => {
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
  const badge = (() => {
    if (!status) return { variant: "secondary" as const, label: "Checking…" }
    if (status.state === "installed") return { variant: "success" as const, label: "Installed" }
    if (status.state === "installed-stale") return { variant: "warning" as const, label: "Update needed" }
    if (status.state === "modified" || status.state === "conflict") return { variant: "warning" as const, label: "Blocked" }
    return { variant: "secondary" as const, label: "Not installed" }
  })()
  const detail = status?.shimPath
    ? `Per-user command for terminals and built-in skills without Node.js or a repository clone. Path: ${status.shimPath}`
    : "Per-user packdeck command for terminals and built-in skills without Node.js or a repository clone."
  return (
    <section className="flex flex-col gap-2" data-testid="settings-cli-shim">
      <Cap>Command line</Cap>
      <Card size="sm" className="gap-0 rounded-[14px] py-0">
        <Setting title="packdeck command" detail={detail}>
          <Badge variant={badge.variant} data-testid="cli-shim-badge" className="text-xs">{badge.label}</Badge>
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
        </Setting>
        {status?.message ? (
          <p className="border-t px-3.5 py-2.5 text-[13px] text-muted-foreground [overflow-wrap:anywhere]" data-testid="cli-shim-message">{status.message}</p>
        ) : null}
        {status?.pathHint ? (
          <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-2.5 text-[13px]" data-testid="cli-shim-path-hint">
            <span className="text-muted-foreground">Add this folder to your shell PATH:</span>
            <code className="min-w-0 flex-1 rounded bg-muted px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]">{status.pathHint}</code>
            <Button variant="outline" size="sm" onClick={() => void copyHint(status.pathHint!)}>Copy</Button>
          </div>
        ) : null}
        {status && status.platform === "win32" && status.state === "installed" && status.addedToUserPath && status.inPath ? (
          <p className="border-t px-3.5 py-2.5 text-[13px] text-muted-foreground">Added to your Windows user PATH. New terminals are sure to find it once you sign in to Windows again. Remove command undoes this entry.</p>
        ) : null}
        {error ? (
          <p className="border-t px-3.5 py-2.5 text-[13px] text-destructive-foreground [overflow-wrap:anywhere]" role="alert" data-testid="cli-shim-error">{error}</p>
        ) : null}
      </Card>
    </section>
  )
}

function PackUpdates() {
  const { state, run } = usePanel()
  const enabled = state.data?.packUpdates === "on"
  const [id, choose] = React.useState("")
  const packs = (state.data?.packs ?? []).filter(isUpdatablePack)
  const selected = packs.find((pack) => pack.id === id)
  return (
    <section className="flex flex-col gap-2">
      <Cap>Pack updates</Cap>
      <Card size="sm" className="gap-0 rounded-[14px] py-0">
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
              <Button size="sm" disabled={state.busy || !selected} onClick={() => void run(() => request("packdeck.update", { id }), `Updating ${id}`)}>Update</Button>
            </div>
            {selected ? (
              <span className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                <span>{selected.source}</span>
                {selected.commit ? <span className="font-mono text-xs">{selected.commit.slice(0, 12)}</span> : null}
              </span>
            ) : null}
          </> : <span className="text-[13px] text-muted-foreground">Add a pack from a link or folder to update it here.</span>}
        </div>}
      </Card>
    </section>
  )
}

function CustomFolders() {
  const { state, set, run } = usePanel()
  const busy = state.busy
  const customRoots = state.data?.customSkillRoots ?? []
  return (
    <section className="flex flex-col gap-2">
      <Cap>Custom skill folders</Cap>
      <Card size="sm" className="gap-0 rounded-[14px] py-0">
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
          <div key={root.id} className="flex items-center gap-3 border-t px-3.5 py-2.5 text-[13px]">
            <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={root.path}>{root.path}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void run(() => request("packdeck.customRoot.remove", { id: root.id }), "Removing custom skill folder")}
            >
              Remove
            </Button>
          </div>
        ))}
      </Card>
    </section>
  )
}

function AgentsSubPage() {
  const { state, keep, run, agents } = usePanel()
  const busy = state.busy
  const crew = state.data?.crew
  const crewStatus = crew?.state === "unknown" ? CREW_UNKNOWN : crew?.state === "off" ? "Infinitary's switch is off" : crew?.state === "on" ? "Badges on" : "Badges off in Plugins"
  const agentsPanel = React.useRef<HTMLElement>(null)
  React.useLayoutEffect(() => {
    if (!state.focusAgents) return
    agentsPanel.current?.focus()
    agentsPanel.current?.scrollIntoView?.({ block: "start" })
    keep({ focusAgents: false })
  }, [state.focusAgents, keep])

  return (
    <section ref={agentsPanel} tabIndex={-1} className="flex flex-col gap-2 outline-none" data-testid="settings-agents-panel">
      <Card size="sm" className="rounded-[14px] py-0">
        <Table>
          <TableBody>
            {[...agents].sort((a, b) => Number(harnessCapabilities(b).detected) - Number(harnessCapabilities(a).detected)).map((agent) => {
              const { id, display: name, formerly, profile, reload } = agent
              const level = profile === "installed-settings" ? "Existing skills and installed-plugin settings" : profile === "none" ? "Installed skills" : "Full"
              const step = reload[0].toUpperCase() + reload.slice(1)
              const cap = harnessCapabilities(agent)
              return (
                <TableRow key={id} data-settings-agent={id} className="hover:bg-transparent">
                  <TableCell className="px-3.5 py-3 whitespace-normal">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <HarnessIcon harness={id} />
                      <b className="text-sm font-semibold [overflow-wrap:anywhere]">{name}</b>
                      {cap.infinitary && crew && crew.state !== "hidden" ? <Badge variant="brand" className="px-1.5 py-0 text-xs font-normal">Infinitary</Badge> : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <i className={`size-1.5 rounded-full ${cap.detected ? "bg-success" : cap.closed ? "bg-warning" : "bg-muted-foreground/40"}`} />
                        {cap.detected ? "Detected" : cap.emptied ? "Its folder is empty" : cap.closed ? "Can't open its folder" : "Not detected"}
                      </span>
                      {formerly ? <span>Formerly {formerly}</span> : null}
                      {agent.command ? <span className="font-mono">{agent.command}</span> : null}
                    </div>
                  </TableCell>
                  <TableCell className="px-3 py-3 whitespace-normal text-[13px]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>{cap.mode === "native" ? "Switches through settings" : cap.mode === "mixed" ? "Switches through settings or by moving folders" : "Switches by moving folders"}</span>
                      {cap.sharesAgents ? (
                        <Badge
                          variant="outline"
                          title={cap.agentsSwitchMode === "settings" ? "Reads shared ~/.agents/skills and switches via native settings" : "Reads shared ~/.agents/skills; disabling moves the shared folder"}
                          className="font-mono text-xs"
                        >
                          .agents shared
                        </Badge>
                      ) : null}
                      <Badge variant={level === "Full" ? "success" : "secondary"} className="text-xs">{level}</Badge>
                    </div>
                  </TableCell>
                  <TableCell className="px-3.5 py-3 text-[13px] whitespace-normal text-muted-foreground [overflow-wrap:anywhere]">{step}</TableCell>
                </TableRow>
              )
            })}
            {crew && crew.state !== "hidden" ? (
              <TableRow aria-label={CREW_LABEL} className="hover:bg-transparent">
                <TableCell className="px-3.5 py-3 whitespace-normal"><b className="text-sm font-semibold">{CREW_LABEL}</b><p className="text-[13px] text-muted-foreground">{crewStatus}</p></TableCell>
                <TableCell className="px-3 py-3"><Badge variant="secondary" className="text-xs">Shows only</Badge></TableCell>
                <TableCell className="px-3.5 py-3 text-[13px] whitespace-normal text-muted-foreground">Start a new task</TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        {crew && crew.state !== "hidden" ? (
          <div className="flex flex-wrap items-center gap-2 border-t px-3.5 py-3">
            <label className="text-[13px] font-medium" htmlFor="crew-source">Infinitary crew source</label>
            <NativeSelect id="crew-source" size="sm" disabled={busy} value={crew?.source ?? "your-word"} onChange={(event) => {
              const value = event.target.value
              void run(() => request("packdeck.plugins.apply", { set: { operations: [{ op: "set", id: CREW_ID, key: "source", value }] } }), "Saving Infinitary crew source")
            }}>
              <NativeSelectOption value="your-word">Packdeck switch</NativeSelectOption>
              <NativeSelectOption value="ask-infinitary">Ask Infinitary</NativeSelectOption>
            </NativeSelect>
            <p className="w-full text-[13px] text-muted-foreground">Enable the badges in Plugins. Packdeck switch assumes Global instructions and skills is on. Ask Infinitary needs Infinitary open and its local command enabled. Ask Infinitary cannot answer on Windows; use Packdeck switch there.</p>
            <p className="w-full text-[13px] text-muted-foreground">{CREW_LIMITS}</p>
          </div>
        ) : null}
      </Card>
    </section>
  )
}

function AdvancedSubPage() {
  const { state, set, run, actions } = usePanel()
  const busy = state.busy
  const takeover = state.data?.singleSkillSwitch === "on"
  const batchLibrary = state.data?.batchLibrarySwitch !== "off"
  const typedName = state.data?.agentDraftSave === "typed-name"
  const withdrawFirst = state.data?.withdrawBeforeRemoval !== "off"
  const packageRunners = state.data?.packageRunners === "on"
  const livePlace = state.data?.liveReply === "tab" ? "tab" : "thread"
  const grokDedupeMode = state.data?.grokDedupeMode === "disable-compat" ? "disable-compat" : "smart-omission"
  const fingerprintSeq = React.useRef(0)
  const [fingerprintBusy, setFingerprintBusy] = React.useState(false)
  React.useEffect(() => {
    if (!busy) return
    fingerprintSeq.current++
    setFingerprintBusy(false)
  }, [busy])
  React.useEffect(() => () => { fingerprintSeq.current++ }, [])

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <Cap>Packdeck modules</Cap>
        <div>
          <Button variant="outline" onClick={() => actions.go("plugins")}>Open Plugins and History</Button>
        </div>
      </section>
      <CommandLineTool />
      <section className="flex flex-col gap-2">
        <Cap>Switching</Cap>
        <Card size="sm" className="gap-0 rounded-[14px] py-0">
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
        <Card size="sm" className="gap-0 rounded-[14px] py-0">
          <Setting title="Live reply" detail="Where a reply shows while an AI writes it during a Send: under its request in the thread, or in a Live tab in the sidebar.">
            <div role="radiogroup" aria-label="Live reply" className="flex gap-1.5">
              {([["thread", "In the thread"], ["tab", "In a Live tab"]] as const).map(([place, label]) => (
                <Button key={place} role="radio" aria-checked={livePlace === place} variant={livePlace === place ? "default" : "outline"} size="sm" disabled={busy} onClick={() => livePlace === place ? undefined : void run(() => request("packdeck.setting.liveReply", { place }))}>{label}</Button>
              ))}
            </div>
          </Setting>
        </Card>
      </section>
      <section className="flex flex-col gap-2">
        <Cap>Diagnostics</Cap>
        <Card size="sm" className="gap-0 rounded-[14px] py-0">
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
            <pre className="fingerprints mx-3.5 mt-0 mb-3 max-h-80 overflow-auto rounded-[7px] bg-muted p-2.5 font-mono text-xs leading-normal whitespace-pre-wrap text-sidebar-foreground [overflow-wrap:anywhere]">{JSON.stringify(state.fingerprints, null, 2)}</pre>
          ) : null}
        </Card>
      </section>
    </div>
  )
}

function CreateGroup({ onOpenConnections }: { onOpenConnections: () => void }) {
  const { state, keep, actions, recentRoutes } = usePanel()
  const aiButtonRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => { void actions.loadRoutes() }, [])
  React.useLayoutEffect(() => {
    if (!state.focusCreateAi) return
    aiButtonRef.current?.focus()
    aiButtonRef.current?.scrollIntoView?.({ block: "center" })
    keep({ focusCreateAi: false })
  }, [state.focusCreateAi, keep])

  const readyRoutes = (state.routes ?? []).filter((r) => r.state === "ready")
  const activeRoute = activeCreateRoute("build-skill", state.routes, state.createAi, recentRoutes)
  const enabledAgents = CREATE_AGENT_CHOICES.filter((agent) => !state.data?.pluginsOff?.includes(`agent:${agent.id}`))
  const selectedAgents = enabledAgents.filter((agent) => !state.createAgentsExcluded.includes(agent.id))

  const toggleTargetAgent = (id: string, on: boolean) => {
    const next = on
      ? state.createAgentsExcluded.filter((item) => item !== id)
      : [...new Set([...state.createAgentsExcluded, id])]
    actions.setCreateAgentsExcluded(next)
  }

  return (
    <section aria-label="Create settings" className="flex flex-col gap-2">
      <Cap>Create</Cap>
      <Card size="sm" className="gap-0 rounded-[14px] py-0">
        <Setting title="AI">
          {readyRoutes.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    ref={aiButtonRef}
                    type="button"
                    aria-label="AI for Create"
                    data-focus-key="settings-create-ai"
                    className="inline-flex h-[34px] items-center gap-2 rounded-[9px] border border-input bg-background px-3 pr-2.5 text-sm font-normal text-foreground outline-none hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-brand"
                  />
                }
              >
                {activeRoute ? <HarnessIcon harness={activeRoute.agent} className="size-[18px] shrink-0" /> : null}
                <span>{activeRoute?.label ?? "Choose AI"}</span>
                <ChevronDownIcon className="size-[15px] text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={MENU}>
                {readyRoutes.map((route) => {
                  const selected = activeRoute?.route === route.route
                  return (
                    <DropdownMenuItem key={route.route} className={MENU_ITEM} onClick={() => actions.setCreateAi(route.route)}>
                      <HarnessIcon harness={route.agent} className="size-[18px] shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{route.label}</span>
                      {selected ? <CheckIcon className="size-4 shrink-0 text-brand-foreground" /> : null}
                    </DropdownMenuItem>
                  )
                })}
                <DropdownMenuSeparator />
                <DropdownMenuItem className={MENU_ITEM} onClick={onOpenConnections}>
                  <PlusIcon className="size-4 text-muted-foreground" />
                  <span>Connect another AI</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Button
              ref={aiButtonRef}
              variant="outline"
              size="sm"
              data-focus-key="settings-create-ai"
              onClick={onOpenConnections}
            >
              {state.routes === null ? "Checking…" : "Connect an AI"}
            </Button>
          )}
        </Setting>

        <Setting title="Make skills for">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label="Make skills for"
                  data-focus-key="settings-create-agents"
                  className="inline-flex h-[34px] items-center gap-2 rounded-[9px] border border-input bg-background px-3 pr-2.5 text-sm font-normal text-foreground outline-none hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-brand"
                />
              }
            >
              {selectedAgents.length > 0 ? <AgentStack agents={selectedAgents} /> : <span className="text-muted-foreground">None selected</span>}
              <ChevronDownIcon className="size-[15px] text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={MENU}>
              {enabledAgents.length ? enabledAgents.map((agent) => {
                const checked = !state.createAgentsExcluded.includes(agent.id)
                return (
                  <DropdownMenuCheckboxItem
                    key={agent.id}
                    checked={checked}
                    closeOnClick={false}
                    className={MENU_ITEM}
                    onCheckedChange={(on) => toggleTargetAgent(agent.id, Boolean(on))}
                  >
                    <HarnessIcon harness={agent.id} className="size-[18px] shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{agent.display}</span>
                  </DropdownMenuCheckboxItem>
                )
              }) : (
                <div className="px-2.5 py-2 text-[13px] text-muted-foreground">Switch an agent on in Plugins first.</div>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </Setting>
      </Card>
    </section>
  )
}

export function Settings() {
  const { state, set, run, agents, actions } = usePanel()
  const busy = state.busy
  const askPanel = state.data?.askPanel === "studio" ? "studio" : "dock"
  const loadoutView = state.data?.loadoutView === "on"
  const packUpdatesOn = state.data?.packUpdates === "on"
  const customRoots = state.data?.customSkillRoots ?? []

  // Open the requested sub-page if a deep-link flag was set by another screen or palette action.
  const page: SettingsPage = state.focusConnections
    ? "connections"
    : state.focusAgents
      ? "agents"
      : state.settingsPage

  React.useEffect(() => {
    if (state.focusConnections && state.settingsPage !== "connections") {
      set({ settingsPage: "connections" })
    } else if (state.focusAgents && state.settingsPage !== "agents") {
      set({ settingsPage: "agents" })
    }
  }, [state.focusConnections, state.focusAgents, state.settingsPage, set])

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

  const openPage = (next: SettingsPage) => set({ settingsPage: next, focusConnections: false, focusAgents: false, focusCreateAi: false })

  const reachedAgents = agentReach(agents).reached.length
  const closedAgents = agents.filter((agent) => !agent.paused && harnessCapabilities(agent).closed).length
  const agentsSummary = [
    reachedAgents ? `${reachedAgents} ready` : "",
    closedAgents ? `${closedAgents} can't open` : "",
  ].filter(Boolean).join(", ") || "None detected"

  const packsSummary = [
    packUpdatesOn ? "Updates on" : "Updates off",
    customRoots.length ? count(customRoots.length, "extra folder") : "",
  ].filter(Boolean).join(", ")

  const readyConnections = (state.routes ?? []).filter((r) => r.state === "ready").length
  const connectionsSummary = state.routes === null
    ? undefined
    : readyConnections > 0
      ? `${readyConnections} connected`
      : "Copy and paste only"

  return (
    <div key={page ?? "settings-root"} className={`settings min-h-0 flex-1 overflow-auto pt-[26px] pb-10 ${EDGE}`}>
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-6">
        {page === "agents" ? (
          <>
            <SubPageHead title="Agents" onBack={() => openPage(null)} />
            <AgentsSubPage />
          </>
        ) : page === "packs" ? (
          <>
            <SubPageHead title="Packs and folders" onBack={() => openPage(null)} />
            <PackUpdates />
            <CustomFolders />
          </>
        ) : page === "connections" ? (
          <>
            <SubPageHead title="AI connections" onBack={() => openPage(null)} />
            <AiConnections />
          </>
        ) : page === "advanced" ? (
          <>
            <SubPageHead title="Advanced" onBack={() => openPage(null)} />
            <AdvancedSubPage />
          </>
        ) : (
          <>
            <ScreenHeading className="text-2xl">Settings</ScreenHeading>

            <CreateGroup onOpenConnections={() => openPage("connections")} />

            <section aria-label="General settings" className="flex flex-col gap-2">
              <Cap>Display and behavior</Cap>
              <Card size="sm" className="gap-0 rounded-[14px] py-0">
                <Setting title="Text size" detail="Use Ctrl + or Ctrl − to change text size. Press Ctrl 0 to reset.">
                  <Button variant="outline" size="sm" aria-label="Zoom out" disabled={!window.packdeckZoom || zoomPct <= 75} onClick={() => changeZoom("out")}>-</Button>
                  <Button variant="outline" size="sm" aria-label="Reset zoom" disabled={!window.packdeckZoom} onClick={() => changeZoom("reset")} className="min-w-[54px] font-mono text-xs">{`${zoomPct}%`}</Button>
                  <Button variant="outline" size="sm" aria-label="Zoom in" disabled={!window.packdeckZoom || zoomPct >= 150} onClick={() => changeZoom("in")}>+</Button>
                </Setting>
                <Setting title="Show details" detail="Show tags and sources on every row in the Library, and a count on every type.">
                  <PanelSwitch checked={state.showDetails} label="Show details" disabled={state.unchecked} onChange={() => actions.setShowDetails(!state.showDetails)} />
                </Setting>
                <Setting title="Talk panel" detail="Where Ask Packdeck opens when you press Ctrl+J: docked beside every view, or as a thread in Create.">
                  <NativeSelect aria-label="Talk panel" size="sm" value={askPanel} disabled={busy} onChange={(e) => { const place = e.target.value; void run(() => request("packdeck.setting.askPanel", { place }), "Saving setting") }}>
                    <NativeSelectOption value="dock">Dock beside every view</NativeSelectOption>
                    <NativeSelectOption value="studio">Thread in Create</NativeSelectOption>
                  </NativeSelect>
                </Setting>
                <Setting title="Loadout view" detail="Show the read-only Loadout tab in the sidebar and search to inspect active items, overlap winners and context cost.">
                  <PanelSwitch checked={loadoutView} label="Loadout view" disabled={busy} onChange={() => void run(() => request("packdeck.setting.loadoutView", { enabled: !loadoutView }), "Saving setting")} />
                </Setting>
                <KeepInTray />
              </Card>
            </section>

            <section aria-label="More settings" className="flex flex-col gap-2">
              <Card size="sm" className="gap-0 overflow-hidden rounded-[14px] py-0">
                <SubPageRow
                  title="Agents"
                  summary={agentsSummary}
                  testId="settings-open-agents"
                  focusKey="settings-open-agents"
                  onOpen={() => openPage("agents")}
                />
                <SubPageRow
                  title="Packs and folders"
                  summary={packsSummary}
                  testId="settings-open-packs"
                  focusKey="settings-open-packs"
                  onOpen={() => openPage("packs")}
                />
                <SubPageRow
                  title="AI connections"
                  summary={connectionsSummary}
                  testId="settings-open-connections"
                  focusKey="settings-open-connections"
                  onOpen={() => openPage("connections")}
                />
                <SubPageRow
                  title="Advanced"
                  testId="settings-open-advanced"
                  focusKey="settings-open-advanced"
                  onOpen={() => openPage("advanced")}
                />
              </Card>
            </section>

            <section aria-label="Restore agent settings" className="flex flex-col gap-2">
              <Card size="sm" className="gap-0 rounded-[14px] py-0 ring-destructive/30">
                <Setting title="Restore agent settings" detail="Puts back what Packdeck changed in your agents. It first lists what it will act on and anything it will leave as it is. Your library stays intact.">
                  <Button variant="destructive" size="sm" disabled={busy} onClick={() => set({ restoreOpen: true })}>Restore settings</Button>
                </Setting>
              </Card>
            </section>
          </>
        )}
      </div>
    </div>
  )
}
