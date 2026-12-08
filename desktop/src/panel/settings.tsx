// Settings: switching, the agents Packdeck reaches, diagnostics and restoring agent settings.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { request } from "./model"
import { usePanel, type Route } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

const AGENTS = [["Claude Code", "Full", "Run /reload-plugins"], ["Codex", "Full", "Start a new session"], ["Antigravity", "Full", "Start a new conversation"], ["Grok Build", "Installed", "Profiles and settings stay untouched; installed skills toggle by moving folders"]]

function Setting({ title, detail, children }: { title: string; detail: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3.5 px-3.5 py-3 not-first:border-t">
      <div className="flex min-w-0 flex-1 flex-col">
        <b className="font-semibold">{title}</b>
        <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</span>
      </div>
      <div className="flex shrink-0 gap-1.5">{children}</div>
    </div>
  )
}

type SignIn = { route: string; label: string; session: string; event: { event: "link"; url: string; paste: boolean } | { event: "device-code"; url: string; code: string; expiresIn: number }; portBusy: boolean }
// Not asked yet, being asked, or its answer: whether the installed Antigravity program is signed in.
type Antigravity = null | "checking" | { signedIn: boolean } | { error: string }

const message = (error: unknown) => (error as Error)?.message || String(error)

// Which way each agent's AI work can go and the sign-in behind it. Codex and Grok Build sign in to Packdeck here: the
// link or device code is shown as text to open in your own browser, as the panel opens no page itself. Claude Code
// and Antigravity use their installed program's own sign-in, made in that program.
function AiConnections() {
  const { state, set, run, actions } = usePanel()
  const [signIn, setSignIn] = React.useState<SignIn | null>(null)
  const [address, setAddress] = React.useState("")
  const [antigravity, setAntigravity] = React.useState<Antigravity>(null)
  const cancelled = React.useRef(new Set<string>())
  React.useEffect(() => { void actions.loadRoutes() }, [])
  // Asking starts the Antigravity program, so it runs only when Check sign-in is pressed, as listing routes never
  // starts it.
  const checkAntigravity = () => {
    setAntigravity("checking")
    request("packdeck.account.antigravity").then((value) => setAntigravity({ signedIn: value?.signedIn === true }), (e) => setAntigravity({ error: message(e) }))
  }

  const copy = async (text: string, said: string) => {
    try { await navigator.clipboard.writeText(text); set({ notice: said }) } catch (error) { set({ error: message(error) }) }
  }
  // Connect answers with the link or code at once; the wait answers when the browser sign-in finishes, fails or is
  // cancelled, and the routes are read again either way.
  const connect = async (route: string, label: string) => {
    set({ error: "", notice: "" })
    let started: SignIn
    try { started = { route, label, ...(await request("packdeck.account.connect", { route })) } } catch (error) { set({ error: message(error) }); return }
    setAddress(""); setSignIn(started)
    try {
      const result = await request("packdeck.account.connect.wait", { session: started.session })
      set({ notice: `Connected ${label}${result?.account ? ` as ${result.account}` : ""}.` })
    } catch (error) {
      if (cancelled.current.has(started.session)) set({ notice: `${label} sign-in cancelled. No account was saved.` })
      else set({ error: message(error) })
    } finally {
      cancelled.current.delete(started.session)
      setSignIn((current) => (current?.session === started.session ? null : current))
      void actions.loadRoutes(true)
    }
  }
  const cancel = () => {
    if (!signIn) return
    cancelled.current.add(signIn.session)
    void request("packdeck.account.connect.cancel", { session: signIn.session }).catch(() => undefined)
  }
  const paste = () => {
    if (!signIn) return
    void request("packdeck.account.connect.paste", { session: signIn.session, address: address.trim() }).catch((error) => set({ error: message(error) }))
  }
  const disconnect = (route: string) => void run(async () => {
    await request("packdeck.account.disconnect", { id: route })
    void actions.loadRoutes(true)
  })
  // A route note already says when a program is not found, or Claude Code is not signed in, and where to sign in.
  const program = (r: Route) => {
    if (r.state !== "ready") return null
    if (r.route === "claude-code") return `Found and signed in${r.account ? ` as ${r.account}` : ""}`
    if (antigravity === null) return "Found; press Check sign-in to ask whether it is signed in"
    if (antigravity === "checking") return "Found; asking whether it is signed in…"
    if ("error" in antigravity) return `Found; could not ask whether it is signed in: ${antigravity.error}`
    if (antigravity.signedIn) return "Found and signed in"
    return "Found, not signed in: sign in inside Antigravity, or run packdeck account connect antigravity in a terminal"
  }

  const routes = state.routes
  const busy = state.busy || Boolean(signIn)
  return (
    <section aria-label="AI connections" className="flex flex-col gap-2">
      <Cap>AI connections</Cap>
      <Card size="sm" className="py-0">
        <Table>
          <TableBody>
            <TableRow className="hover:bg-transparent">
              <TableCell className="px-3"><b className="font-semibold">Copy and paste</b></TableCell>
              <TableCell className="px-3"><Badge variant="success">ready</Badge></TableCell>
              <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">Every agent, no sign-in: you read each request, copy it and paste the reply back.</TableCell>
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
                    <div>{[packdeckSignIn ? r.account : null, r.model, r.note].filter(Boolean).join(" · ")}</div>
                  </TableCell>
                  <TableCell className="px-3 text-right align-top">
                    {packdeckSignIn ? (r.state === "ready"
                      ? <Button variant="outline" size="xs" disabled={busy} onClick={() => disconnect(r.route)}>Disconnect</Button>
                      : <Button variant="outline" size="xs" disabled={busy} onClick={() => void connect(r.route, r.label)}>Connect</Button>) : null}
                    {r.route === "antigravity" && r.state === "ready" ? <Button variant="outline" size="xs" disabled={antigravity === "checking"} onClick={checkAntigravity}>Check sign-in</Button> : null}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
        {signIn ? <SignInSteps signIn={signIn} address={address} onAddress={setAddress} onPaste={paste} onCopy={copy} onCancel={cancel} /> : null}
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
        <Button size="xs" variant="outline" onClick={onCancel}>Cancel</Button>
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

export function Settings() {
  const { state, set, run } = usePanel()
  const busy = state.busy
  const takeover = state.data?.singleSkillSwitch === "on"
  const batchLibrary = state.data?.batchLibrarySwitch !== "off"
  const typedName = state.data?.agentDraftSave === "typed-name"
  const customRoots = state.data?.customSkillRoots ?? []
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
  return (
    <div key="settings" className="settings min-h-0 flex-1 overflow-auto px-[18px] pt-1 pb-5">
      <div className="flex max-w-[720px] flex-col gap-[18px] pt-3.5">
        <section className="flex flex-col gap-2">
          <Cap>Display</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Zoom" detail="Scale the interface between 75% and 150% (Ctrl + / - / 0).">
              <Button variant="outline" size="sm" aria-label="Zoom out" disabled={busy || !window.packdeckZoom || zoomPct <= 75} onClick={() => changeZoom("out")}>-</Button>
              <Button variant="outline" size="sm" aria-label="Reset zoom" disabled={busy || !window.packdeckZoom} onClick={() => changeZoom("reset")} className="min-w-[54px] font-mono text-xs">{`${zoomPct}%`}</Button>
              <Button variant="outline" size="sm" aria-label="Zoom in" disabled={busy || !window.packdeckZoom || zoomPct >= 150} onClick={() => changeZoom("in")}>+</Button>
            </Setting>
          </Card>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Switching</Cap>
          <Card size="sm" className="gap-0 py-0">
            <Setting title="Single-skill plugin takeover" detail="Switch an installed plugin off when a profile holds one of its skills on its own.">
              <PanelSwitch checked={takeover} label="Single-skill plugin takeover" disabled={busy} onChange={() => void run(() => request("packdeck.setting", { enabled: !takeover }))} />
            </Setting>
            <Setting title="Batch switch library skills" detail="Allow the multi-select toolbar in Skills to enable or disable library pack skills alongside installed skills.">
              <PanelSwitch checked={batchLibrary} label="Batch switch library skills" disabled={busy} onChange={() => void run(() => request("packdeck.setting.batchLibrary", { enabled: !batchLibrary }))} />
            </Setting>
            <Setting title="Save agent drafts from your terminal" detail="A build draft made with packdeck commands, as your agent makes them, is saved with Save in this app. On, you can also save one by running packdeck confirm in your own terminal and typing its name.">
              <PanelSwitch checked={typedName} label="Save agent drafts from your terminal" disabled={busy} onChange={() => void run(() => request("packdeck.setting.agentDraftSave", { mode: typedName ? "app" : "typed-name" }))} />
            </Setting>
          </Card>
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
                })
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
                  onClick={() => void run(() => request("packdeck.customRoot.remove", { id: root.id }))}
                >
                  Remove
                </Button>
              </div>
            ))}
          </Card>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Agents</Cap>
          <Card size="sm" className="py-0">
            <Table>
              <TableBody>
                {AGENTS.map(([name, level, step]) => (
                  <TableRow key={name} className="hover:bg-transparent">
                    <TableCell className="px-3"><b className="font-semibold">{name}</b></TableCell>
                    <TableCell className="px-3"><Badge variant={level === "Full" ? "success" : "warning"}>{level}</Badge></TableCell>
                    <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">{step}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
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
                aria-label={state.fingerprints ? "Hide skill fingerprints" : "Inspect skill fingerprints"}
                data-focus-key="fingerprints"
                disabled={busy}
                onClick={() => (state.fingerprints ? set({ fingerprints: null }) : void run(async () => { set({ fingerprints: await request("packdeck.fingerprint") }) }))}
              >
                {state.fingerprints ? "Hide" : "Inspect"}
              </Button>
            </Setting>
            {state.fingerprints ? (
              <pre className="fingerprints mx-3.5 mt-0 mb-3 max-h-80 overflow-auto rounded-[7px] bg-muted p-2.5 font-mono text-[11.5px] leading-normal whitespace-pre-wrap text-sidebar-foreground [overflow-wrap:anywhere]">{JSON.stringify(state.fingerprints, null, 2)}</pre>
            ) : null}
          </Card>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Danger zone</Cap>
          <Card size="sm" className="gap-0 py-0 ring-destructive/30">
            <Setting title="Restore agent settings" detail="Turns profiles off, releases skill switches, restores quarantined folders, takes hooks and tool servers out of generated plugins, forgets every yes given to them and puts back the settings Packdeck changed. Your library stays.">
              {state.confirmRestore ? (
                <>
                  <Button variant="destructive" size="sm" disabled={busy} onClick={() => void run(async () => { const result = await request("packdeck.restore"); set({ confirmRestore: false }); return result })}>Confirm restore</Button>
                  <Button variant="outline" size="sm" disabled={busy} onClick={() => set({ confirmRestore: false })}>Cancel</Button>
                </>
              ) : (
                <Button variant="destructive" size="sm" disabled={busy} onClick={() => set({ confirmRestore: true })}>Restore settings</Button>
              )}
            </Setting>
          </Card>
        </section>
      </div>
    </div>
  )
}
