import * as React from "react"
import { cn } from "cn"

export type HarnessIconKey =
  | "claude"
  | "codex"
  | "antigravity"
  | "gemini"
  | "grok"
  | "agents"
  | "cursor"
  | "cursor-system"
  | "pi"
  | "custom"

export function harnessIconKeyFromPackId(packId: string): HarnessIconKey | null {
  if (!packId.startsWith("installed:")) return null
  const rootId = packId.slice("installed:".length)
  if (rootId === "claude" || rootId === "codex" || rootId === "gemini" || rootId === "grok" || rootId === "agents" || rootId === "cursor" || rootId === "cursor-system" || rootId === "pi") {
    return rootId
  }
  return "custom"
}

export function HarnessIcon({
  harness,
  packId,
  className,
}: {
  harness?: HarnessIconKey
  packId?: string
  className?: string
}) {
  const key = harness ?? (packId ? harnessIconKeyFromPackId(packId) : null) ?? "custom"
  const base = cn("size-4 shrink-0", className)

  if (key === "claude") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="#d97757" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true" className={base}>
        <line x1="8" y1="2" x2="8" y2="14" />
        <line x1="2" y1="8" x2="14" y2="8" />
        <line x1="3.75" y1="3.75" x2="12.25" y2="12.25" />
        <line x1="12.25" y1="3.75" x2="3.75" y2="12.25" />
      </svg>
    )
  }

  if (key === "codex") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true" className={base}>
        <polygon points="8,1.8 13.4,4.9 13.4,11.1 8,14.2 2.6,11.1 2.6,4.9" />
        <circle cx="8" cy="8" r="2.2" />
      </svg>
    )
  }

  if (key === "antigravity" || key === "gemini") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true" className={base}>
        <path d="M8 1.8C8.6 5.4 10.6 7.4 14.2 8C10.6 8.6 8.6 10.6 8 14.2C7.4 10.6 5.4 8.6 1.8 8C5.4 7.4 7.4 5.4 8 1.8Z" />
      </svg>
    )
  }

  if (key === "grok") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true" className={base}>
        <circle cx="8" cy="8" r="5.2" />
        <line x1="3.2" y1="12.8" x2="13.2" y2="2.8" />
      </svg>
    )
  }

  if (key === "agents") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={base}>
        <circle cx="5.5" cy="5.5" r="2.2" />
        <circle cx="10.8" cy="6.2" r="1.9" />
        <path d="M2 13c.4-2.1 1.8-3.2 3.5-3.2S8.6 10.9 9 13" />
        <path d="M9.6 12.8c.3-1.5 1.3-2.4 2.6-2.4 1.1 0 2 .7 2.3 2.4" />
      </svg>
    )
  }

  if (key === "cursor" || key === "cursor-system") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true" className={base}>
        <polygon points="3,2.2 13.2,7.2 8.4,8.8 6.8,13.6" />
      </svg>
    )
  }

  if (key === "pi") {
    return (
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={base}>
        <path d="M2.8 4.2h10.4" />
        <path d="M5.6 4.2v8.2" />
        <path d="M10.4 4.2v6.6c0 1 .6 1.6 1.6 1.6" />
      </svg>
    )
  }

  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={base}>
      <path d="M2 4.5a1.5 1.5 0 0 1 1.5-1.5h2.9l1.4 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z" />
    </svg>
  )
}
