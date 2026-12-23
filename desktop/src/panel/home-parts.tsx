// The pieces Home, the first minute and a profile's page share.
import * as React from "react"

import { HarnessIcon, type AgentIdentity } from "@/components/harness-icons"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"

import { loadedCoverage } from "./home-model"
import { isSkillMember, isWholePackMember, type Profile, type Reload } from "./model"
import { usePanel } from "./panel-state"

export const MEDIUM = "h-9 rounded-[9px] px-3.5 font-[550]"
export const SMALL = "h-8 rounded-lg px-3 text-[13px] font-[550]"
export const BIG = "h-[46px] rounded-[11px] px-[22px] text-[15px] font-semibold"
export const MENU = "w-[248px] rounded-xl p-1.5"
export const MENU_ITEM = "h-9 gap-2.5 rounded-lg px-2.5"
export const QUIET = "h-auto rounded-lg px-1 py-1 text-sm font-medium text-muted-foreground hover:bg-transparent hover:text-foreground hover:underline dark:hover:bg-transparent"

export function Fold({ title, open, children }: { title: string; open?: boolean; children: React.ReactNode }) {
  const details = React.useRef<HTMLDetailsElement>(null)
  // Opened from outside only, so the person can still fold it: a value React kept would open it again on every redraw.
  React.useEffect(() => { if (open && details.current) details.current.open = true }, [open])
  return (
    <details ref={details} className="mt-3.5">
      <summary className="cursor-pointer rounded-sm py-1 text-sm font-medium text-muted-foreground hover:text-foreground">{title}</summary>
      <div className="grid gap-1.5 pt-1.5 pl-4 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{children}</div>
    </details>
  )
}

export function AgentStack({ agents, off, has }: { agents: AgentIdentity[]; off?: boolean; has?: Set<string> }) {
  const shown = has ? agents.filter((agent) => has.has(agent.id)) : agents
  return (
    <span role="img" aria-label={shown.length ? shown.map((agent) => agent.display).join(", ") : "No agent yet"} className={`flex shrink-0 items-center gap-1.5 transition-opacity duration-150 ${off ? "opacity-35 grayscale" : ""}`}>
      {shown.map((agent) => <HarnessIcon key={agent.id} harness={agent.id} className="size-[18px]" />)}
    </span>
  )
}

export function ReloadSteps({ steps }: { steps: Reload[] }) {
  const { agents } = usePanel()
  return (
    <ul className="grid w-full list-none grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-x-3.5 gap-y-2.5 p-0 text-[13px]" aria-label="How to tell each agent">
      {steps.map((step) => {
        const agent = agents.find((item) => item.display === step.agent)
        return (
          <li key={step.agent} className="flex items-center gap-2.5">
            {agent ? <HarnessIcon harness={agent.id} className="size-[18px]" /> : null}
            <span>{step.agent}<span className="block text-muted-foreground first-letter:uppercase">{step.step}</span></span>
          </li>
        )
      })}
    </ul>
  )
}

export function Sheet({ title, description, onClose, busy, wide, children, testId }: { title: string; description?: React.ReactNode; onClose: () => void; busy?: boolean; wide?: boolean; children: React.ReactNode; testId?: string }) {
  // The control that opened a sheet can be gone when it closes: a menu item, or the search box. The keyboard then goes
  // on from the screen's heading instead of from the top of the window.
  const opener = React.useRef(document.activeElement)
  React.useEffect(() => {
    const from = opener.current
    return () => {
      setTimeout(() => {
        if (document.activeElement && document.activeElement !== document.body) return
        const back = from instanceof HTMLElement && from.isConnected && from !== document.body ? from : document.querySelector<HTMLElement>("#content h1[tabindex], #nav [aria-current=page]")
        back?.focus()
      })
    }
  }, [])
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent showCloseButton={false} data-testid={testId} className={`block max-h-[88vh] overflow-y-auto rounded-2xl p-[22px] ${wide ? "sm:max-w-[520px]" : "sm:max-w-[440px]"}`}>
        <DialogTitle className="text-lg leading-snug font-[620] [overflow-wrap:anywhere]">{title}</DialogTitle>
        {description ? <DialogDescription className="mt-1.5">{description}</DialogDescription> : null}
        {children}
      </DialogContent>
    </Dialog>
  )
}

export const SheetEnd = ({ children }: { children: React.ReactNode }) => <div className="mt-5 flex flex-wrap justify-end gap-2">{children}</div>

export function SheetRow({ title, detail, children }: { title: React.ReactNode; detail?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3 border-t py-2.5 first:border-t-0">
      <div className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">{title}{detail ? <span className="block text-[13px] font-normal text-muted-foreground">{detail}</span> : null}</div>
      {children}
    </li>
  )
}

// Shows a refusal in full where the action was taken, and tells the notices above the screens not to say it again.
export function Refusal({ children }: { children: string }) {
  const { set } = usePanel()
  React.useLayoutEffect(() => {
    set({ refusalShown: children })
    return () => set((now) => (now.refusalShown === children ? { refusalShown: "" } : {}))
  }, [children, set])
  return <Alert variant="destructive" className="mt-3.5"><AlertDescription className="whitespace-pre-wrap [overflow-wrap:anywhere]">{children}</AlertDescription></Alert>
}

// Everything a profile brings: its own members, and what its whole packs hold.
export function useContents() {
  const { hooks, subagents, mcpServers, commands, parts, memberSkills } = usePanel()
  return (p: Profile) => {
    const whole = new Set(p.members.filter(isWholePackMember).map((member) => member.packId))
    const single = p.members.filter((member) => !isSkillMember(member))
    const names = (kind: string, record: { id: string; packId: string; name?: string }) => single.some((m) => m.kind === kind &&
      (m.memberId ? m.memberId === record.id : m.packId === record.packId && m.memberName?.toLowerCase() === record.name?.toLowerCase()))
    return {
      whole,
      skills: memberSkills(p),
      hooks: hooks.filter((item) => whole.has(item.packId) || single.some((m) => m.kind === "hook" && m.memberId === item.id)),
      servers: mcpServers.filter((item) => whole.has(item.packId) || names("mcp", item)),
      subagents: subagents.filter((item) => whole.has(item.packId) || names("agent", item)),
      commands: commands.filter((item) => whole.has(item.packId) || names("command", item)),
      parts: parts.filter((part) => (part.packId && whole.has(part.packId)) || single.some((m) => (m.kind === "hook" || m.kind === "mcp") && m.memberId === part.id)),
    }
  }
}

// Which agents read each skill now, for the names given.
export function useLoaded(names: string[]) {
  const { dedupe, installed } = usePanel()
  const key = names.join("\n")
  return React.useMemo(() => new Map(loadedCoverage(key ? key.split("\n") : [], dedupe, installed).map((row) => [row.name, row.have])), [key, dedupe, installed])
}

// The pressed control is gone once another screen takes its place, so the new screen's heading takes the focus and a
// keyboard goes on from the top of it.
export function ScreenHeading({ className = "", children }: { className?: string; children: React.ReactNode }) {
  const heading = React.useRef<HTMLHeadingElement>(null)
  React.useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) heading.current?.focus({ preventScroll: true })
  }, [])
  return <h1 ref={heading} tabIndex={-1} className={`leading-tight font-[650] tracking-[-.02em] outline-none [overflow-wrap:anywhere] ${className}`}>{children}</h1>
}
