import * as React from "react"

import { Button } from "@/components/ui/button"
import type { UpdateCheck } from "../../../src/update-check"

import { MEDIUM } from "./home-parts"
import { packTitle, request } from "./model"
import { usePanel } from "./panel-state"
import { safetyText, SideDrawer } from "./safety-drawer"

export function UpdateCheckButton() {
  const { state, actions, packFor } = usePanel()
  const [open, setOpen] = React.useState(false)
  const [checking, setChecking] = React.useState(false)
  const [packs, setPacks] = React.useState<UpdateCheck[] | null>(null)
  const [failed, setFailed] = React.useState(false)
  const allowed = state.data?.packUpdates === "on"
  const check = async () => {
    setOpen(true)
    if (checking) return
    setChecking(true)
    setFailed(false)
    try { setPacks(await request("packdeck.update.check")) }
    catch { setFailed(true) }
    finally { setChecking(false) }
  }
  return <>
    <Button variant="ghost" className={MEDIUM} data-focus-key="check-updates" disabled={state.busy} onClick={() => void check()}>Check updates</Button>
    {open ? (
      <SideDrawer title="Pack updates" description="Checking leaves your packs, profiles and approvals unchanged." onClose={() => setOpen(false)}>
        {checking ? <p role="status" className="text-muted-foreground">Checking upstream revisions…</p>
          : failed ? <p role="alert">Packdeck could not check for updates.</p>
          : packs?.length ? <ul className="flex flex-col gap-1">
            {packs.map((item) => {
              const pack = packFor(item.id)
              const title = pack ? packTitle(pack) : item.id
              return <li key={item.id} className="flex min-h-9 items-center justify-between gap-3 py-1 [overflow-wrap:anywhere]">
                <span className="min-w-0">{safetyText(title)}</span>
                {item.status === "available" ? <Button variant="ghost" className="h-auto shrink-0 px-1 py-1 text-xs font-normal text-warning-foreground" aria-label={allowed ? `Review update for ${title}` : `Enable pack updates to review ${title}`} onClick={() => {
                  setOpen(false)
                  if (allowed) actions.updatePack(item.id, title)
                  else actions.go("settings")
                }}>{allowed ? "Review update" : "Enable pack updates"}</Button>
                  : <span className="max-w-[52%] shrink-0 text-right text-xs text-muted-foreground">{item.status === "current" ? "Up to date" : item.reason}</span>}
              </li>
            })}
          </ul> : <p className="text-muted-foreground">No library packs to check.</p>}
      </SideDrawer>
    ) : null}
  </>
}
