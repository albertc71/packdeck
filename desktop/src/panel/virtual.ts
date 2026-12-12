import * as React from "react"
import { type CatalogSkill, type HarnessSkillState } from "./model"

const gap = 12
const paddingX = 18
const paddingY = 14
const minColumn = 285

export function movesSharedFolder(state: HarnessSkillState) {
  return state.status === "on" && state.mode === "quarantine" && state.detail?.startsWith("Moves shared folder")
}

// Flex wraps whole controls. Dividing their total width by the available width misses partly filled lines.
function lines(width: number, widths: number[], spacing: number) {
  let used = 0, count = 1
  for (const size of widths) {
    if (used && used + size > width) {
      count++
      used = 0
    }
    used += size + spacing
  }
  return count
}

// Reserve the description before its file arrives. Cards and both variable-content cells also scroll
// when a fallback font or an unusually wide label exceeds the estimate for the bundled font.
function rowHeight(catalog: CatalogSkill[], width: number, grid: boolean, labels: Record<string, string>) {
  const agentWidth = Math.max(1, grid ? width - 28 : width * 0.4 - 16)
  const infoWidth = Math.max(1, grid ? width - 28 : width * 0.6 - 40 - 116 - 16)
  let height = 0
  for (const item of catalog) {
    const badges = item.states.map((state) => {
      const status = state.status === "on" ? (item.kept.includes(state.harness) ? 8 : 0)
        : state.status === "off-packdeck" ? 4 : state.status === "off-external" ? 13 : state.status.length + 1
      return 34 + (state.canToggle ? 0 : 16) + 7 * ((labels[state.harness] ?? state.harness).length + status)
    })
    const warning = item.states.some(movesSharedFolder) ? 4 + 18 * Math.ceil(300 / Math.max(1, agentWidth - 16)) : 0
    const agents = lines(agentWidth, badges, 4) * 28 - 4 + warning
    const source = [Math.min(infoWidth, 22 + 7 * item.sourceLabel.length)]
    if (item.system) source.push(66)
    if (item.canToggle && (item.copies > 1 || item.reach.length)) source.push(item.copies > 1 && item.reach.length ? 236 : 152)
    if (item.quarantined) source.push(104)
    if (item.isSymlink) source.push(64)
    if (item.pack.builtWithAi) source.push(92)
    const title = item.name.length * 9
    const tags = item.tags.length ? 26 : 0
    if (grid) {
      const metadata = lines(infoWidth, [...source, tags ? 80 : 52], 6) * 26 - 2
      // Padding, two title lines, description, three gaps and the agent divider.
      height = Math.max(height, 28 + 40 + 36 + 18 + 9 + metadata + tags + agents)
    } else {
      const metadata = lines(infoWidth, [Math.min(infoWidth, title), ...source], 6) * 26 - 6
      const info = metadata + (title > infoWidth ? 20 : 0) + tags + 18
      height = Math.max(height, 18 + Math.max(info, agents))
    }
  }
  return Math.max(1, height)
}

export function useVirtualRows(catalog: CatalogSkill[], items: CatalogSkill[], grid: boolean, filters: string, labels: Record<string, string>, readerKey?: string) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [view, setView] = React.useState<{ width: number; height: number; top: number } | null>(null)
  const [focusKey, setFocusKey] = React.useState<string>()
  const measure = React.useCallback(() => {
    if (!ref.current) return
    const { clientWidth: width, clientHeight: height, scrollTop: top } = ref.current
    setView((old) => old && old.width === width && old.height === height && old.top === top ? old : { width, height, top })
  }, [])

  React.useLayoutEffect(() => {
    const node = ref.current!
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(node)
    if (!observer) window.addEventListener("resize", measure)
    // A disabled button can blur to body until run restores it. Only a new focus destination replaces its pin.
    const focus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element) || target === document.body || target.closest('[role="dialog"]')) return
      setFocusKey(node.contains(target) ? target.closest<HTMLElement>("[data-skill-key]")?.dataset.skillKey : undefined)
    }
    document.addEventListener("focusin", focus)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measure)
      document.removeEventListener("focusin", focus)
    }
  }, [measure])

  React.useLayoutEffect(() => {
    ref.current!.scrollTop = 0
    measure()
  }, [filters, grid, measure])

  const width = Math.max(1, (view?.width ?? 0) - paddingX * 2)
  const columns = grid ? Math.max(1, Math.floor((width + gap) / (minColumn + gap))) : 1
  const count = Math.ceil(items.length / columns)
  // A measured zero-size container has no layout (notably jsdom). Before measurement mount no rows.
  const noLayout = view?.width === 0 && view.height === 0
  const measured = view !== null
  const rowWidth = grid ? (noLayout ? minColumn : (width + gap) / columns - gap) : Math.max(480, width)
  const height = React.useMemo(() => measured ? rowHeight(catalog, rowWidth, grid, labels) : 1, [catalog, rowWidth, grid, labels, measured])
  const stride = height + (grid ? gap : 0)
  const total = Math.max(0, count * stride - (grid ? gap : 0))
  const top = Math.max(0, Math.min((view?.top ?? 0) - paddingY, total - (view?.height ?? 0) + paddingY))
  const start = noLayout ? 0 : Math.max(0, Math.floor(top / stride) - 1)
  const end = noLayout ? count : Math.min(count, Math.ceil((top + (view?.height ?? 0)) / stride) + 1)
  const rows = React.useMemo(() => {
    if (!measured) return []
    const indices = new Set<number>()
    for (let i = start; i < end; i++) indices.add(i)
    for (const key of [focusKey, readerKey]) {
      if (!key) continue
      const index = items.findIndex((item) => item.key === key)
      if (index < 0) continue
      const row = Math.floor(index / columns)
      // Adjacent rows keep both Tab directions in document order even across a virtual gap.
      for (let i = Math.max(0, row - 1); i <= Math.min(count - 1, row + 1); i++) indices.add(i)
    }
    return [...indices].sort((a, b) => a - b)
  }, [items, columns, count, start, end, focusKey, readerKey, measured])
  return { ref, measure, rows, count, columns, height, stride, total }
}
