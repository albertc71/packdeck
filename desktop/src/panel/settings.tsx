// Settings: switching, the agents Packdeck reaches, diagnostics and restoring agent settings.
import * as React from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table"

import { request } from "./model"
import { usePanel } from "./panel-state"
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

type Route = { agent: string; label: string; route: string; state: string; model: string | null; account: string | null; note: string }

// Read-only: which way each agent's AI work can go and whether a sign-in stands behind it. Copy and paste needs none.
function AiRoutes() {
  const [routes, setRoutes] = React.useState<Route[] | null>(null)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    let live = true
    request("packdeck.routes").then((value) => { if (live) setRoutes(value) }, (e) => { if (live) setError((e as Error)?.message || String(e)) })
    return () => { live = false }
  }, [])
  return (
    <section aria-label="AI routes" className="flex flex-col gap-2">
      <Cap>AI routes</Cap>
      <Card size="sm" className="py-0">
        <Table>
          <TableBody>
            <TableRow className="hover:bg-transparent">
              <TableCell className="px-3"><b className="font-semibold">Copy and paste</b></TableCell>
              <TableCell className="px-3"><Badge variant="success">ready</Badge></TableCell>
              <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">Every agent, no sign-in: you read each request, copy it and paste the reply back.</TableCell>
            </TableRow>
            {routes === null && !error ? (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={3} className="px-3 text-xs text-muted-foreground" role="status">Checking subscription routes…</TableCell>
              </TableRow>
            ) : null}
            {(routes ?? []).map((r) => (
              <TableRow key={r.agent} className="hover:bg-transparent">
                <TableCell className="px-3"><b className="font-semibold">{r.label}</b></TableCell>
                <TableCell className="px-3"><Badge variant={r.state === "ready" ? "success" : "secondary"}>{r.state}</Badge></TableCell>
                <TableCell className="px-3 text-xs whitespace-normal text-muted-foreground">{[r.account, r.model, r.note].filter(Boolean).join(" · ")}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {error ? <p className="px-3 pb-2.5 text-xs text-destructive-foreground">{error}</p> : null}
      </Card>
    </section>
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
        <AiRoutes />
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
