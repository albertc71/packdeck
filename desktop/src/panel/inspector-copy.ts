// The copy buttons of the hook, subagent and MCP server inspectors.
import * as React from "react"

import { usePanel } from "./panel-state"

export function useInspectorCopy() {
  const { state, set } = usePanel()
  const [copied, setCopied] = React.useState<{ which: string } | null>(null)
  // Only the latest copy shows a result. Unmounting counts as a later one, so a write still pending then shows nothing.
  const latestCopy = React.useRef(0)
  React.useEffect(() => () => { latestCopy.current++ }, [])
  React.useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(null), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])

  const copyText = async (which: string, value: string) => {
    const attempt = ++latestCopy.current
    let failed = false
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      failed = true
    }
    if (attempt !== latestCopy.current) return
    setCopied(failed ? null : { which })
    set({ notice: failed ? "" : "Copied", clipboardFailed: failed ? state.reader : null })
  }

  return { copiedKey: copied?.which ?? null, copyText }
}
