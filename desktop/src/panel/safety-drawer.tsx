import * as React from "react"
import { Dialog as Primitive } from "@base-ui/react/dialog"

import { XIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Dialog, DialogClose, DialogDescription, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog"

import { INVISIBLE } from "../../../src/line-diff"

const codePoint = (match: string) => `U+${match.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`
export const safetyText = (text: string) => text.replace(INVISIBLE, codePoint).replace(/\p{Variation_Selector}/gu, codePoint)

export function SideDrawer({ title, description, onClose, children }: { title: string; description?: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogPortal>
        <DialogOverlay className="bg-transparent" />
        <Primitive.Popup className="fixed inset-y-0 right-0 z-50 flex w-[min(100%,390px)] flex-col bg-muted text-sm shadow-lg outline-none">
          <div className="flex shrink-0 items-start justify-between gap-3 px-5 pt-5 pb-3">
            <div className="min-w-0">
              <DialogTitle className="text-lg font-semibold">{title}</DialogTitle>
              {description ? <DialogDescription className="mt-1 [overflow-wrap:anywhere]">{description}</DialogDescription> : null}
            </div>
            <DialogClose render={<Button variant="ghost" size="icon-sm" aria-label="Close panel" />}><XIcon /></DialogClose>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">{children}</div>
        </Primitive.Popup>
      </DialogPortal>
    </Dialog>
  )
}

export type SafetyFinding = { severity: "blocker" | "warning"; file: string | null; line: number | null; message: string; blocking?: boolean; source?: "ai" }

export function SafetyFindings({ findings }: { findings: SafetyFinding[] }) {
  return findings.length ? (
    <ul className="flex flex-col gap-3">
      {findings.map((finding, index) => {
        const ai = finding.source === "ai"
        const blocker = finding.severity === "blocker" && finding.blocking !== false && !ai
        const state = ai ? "AI advisory" : blocker ? "Blocker" : finding.severity === "blocker" ? "Blocker, not chosen" : "Warning"
        const location = [finding.file ? safetyText(finding.file) : null, finding.line ? `line ${finding.line}` : null].filter(Boolean).join(": ")
        return (
          <li key={index} className="flex gap-2.5 [overflow-wrap:anywhere]">
            <span className={`mt-[7px] size-1.5 shrink-0 rounded-full ${ai ? "bg-brand" : blocker ? "bg-destructive" : "bg-warning"}`} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap justify-between gap-x-2 text-xs text-muted-foreground">
                {location ? <span className="font-mono">{location}</span> : null}<span className="ml-auto">{state}</span>
              </div>
              <p className="mt-0.5">{safetyText(finding.message)}</p>
            </div>
          </li>
        )
      })}
    </ul>
  ) : <p className="text-sm text-muted-foreground">No findings.</p>
}
