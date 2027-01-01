// Draws only the Library's lines near the window. Every line's height is known before it is drawn, so nothing is
// measured and no row moves once it is on screen.
import * as React from "react"

import type { EntryKind, LibraryLine } from "./library-model"

const ROW = 52
const TILE = 126
const GAP = 14
const MIN_TILE = 224
const HEADING = 60
const DETAILS = 24

// Hook tiles reserve two 18px lines and a 4px gap for the command, even when it fits on one line. A mod's stands among them.
export const tileHeight = (details: boolean, kind: EntryKind) => TILE + (kind === "hooks" || kind === "mods" ? 40 : 0) + (details ? DETAILS : 0)
export const lineHeight = (line: LibraryLine, details: boolean) =>
  line.type === "group" ? HEADING : line.type === "row" ? ROW + (details ? DETAILS : 0) : tileHeight(details, line.entries[0].kind) + GAP

// The first index whose end is past `at`.
function lineAt(ends: number[], at: number) {
  let low = 0, high = ends.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (ends[middle] > at) high = middle
    else low = middle + 1
  }
  return low
}

export function useLibraryColumns() {
  const [columns, setColumns] = React.useState(1)
  const inner = React.useRef<HTMLDivElement>(null)
  const count = React.useCallback(() => {
    if (inner.current) setColumns(Math.max(1, Math.floor((inner.current.clientWidth + GAP) / (MIN_TILE + GAP))))
  }, [])
  return { columns, inner, count }
}

// openKey is the item whose panel is open. Its row stays drawn like the focused one, as closing the panel puts the
// keyboard back on it.
export function useVisibleLines({ lines, details, columns, onMeasure, inner, resetKey, openKey }: {
  lines: LibraryLine[]; details: boolean; columns: number; onMeasure: () => void; inner: React.RefObject<HTMLDivElement | null>; resetKey: string; openKey?: string
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [view, setView] = React.useState<{ height: number; top: number; empty: boolean } | null>(null)
  const [focusKey, setFocusKey] = React.useState<string>()
  const control = React.useRef<HTMLElement | null>(null)
  const previous = React.useRef<{ lines: LibraryLine[]; ends: number[]; columns: number; top: number; height: number } | null>(null)

  const { ends, lineOf } = React.useMemo(() => {
    const ends: number[] = [], lineOf = new Map<string, number>()
    let end = 0
    lines.forEach((line, index) => {
      ends.push(end += lineHeight(line, details))
      if (line.type === "tiles") for (const entry of line.entries) lineOf.set(entry.key, index)
      else lineOf.set(line.key, index)
    })
    return { ends, lineOf }
  }, [lines, details])
  const total = ends.at(-1) ?? 0

  const measure = React.useCallback(() => {
    const node = ref.current
    if (!node) return
    onMeasure()
    const next = { height: node.clientHeight, top: node.scrollTop, empty: node.clientWidth === 0 && node.clientHeight === 0 }
    setView((old) => old && old.height === next.height && old.top === next.top && old.empty === next.empty ? old : next)
  }, [onMeasure])

  React.useLayoutEffect(() => {
    const node = ref.current!
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(node)
    if (inner.current) observer?.observe(inner.current)
    if (!observer) window.addEventListener("resize", measure)
    // A disabled button can lose focus to the page until its request ends, and a menu, dialog or the item's own panel
    // gives the focus back to the row it came from. Only focus that goes elsewhere lets the row go.
    const focus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element) || target === document.body) return
      control.current = node.contains(target) ? target.closest<HTMLElement>("[data-focus-key]") : null
      if (target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [data-item-panel]')) return
      setFocusKey(node.contains(target) ? target.closest<HTMLElement>("[data-item]")?.dataset.item : undefined)
    }
    document.addEventListener("focusin", focus)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measure)
      document.removeEventListener("focusin", focus)
    }
  }, [measure, inner])

  React.useLayoutEffect(() => {
    previous.current = null
    ref.current!.scrollTop = 0
    measure()
  }, [resetKey, measure])

  // Another number of columns puts each tile on another line. What was at the top, or what the person is on, stays put.
  React.useLayoutEffect(() => {
    if (!view || view.empty) return
    const old = previous.current
    previous.current = { lines, ends, columns, top: view.top, height: view.height }
    if (!old || old.columns === columns) return
    const keys = (line: LibraryLine | undefined) => !line ? [] : line.type === "tiles" ? line.entries.map((entry) => entry.key) : [line.key]
    const oldLine = (key: string | undefined) => key === undefined ? -1 : old.lines.findIndex((line) => keys(line).includes(key))
    const startOf = (list: number[], index: number) => index > 0 ? list[index - 1] : 0
    const first = lineAt(old.ends, old.top)
    let from = first, key = keys(old.lines[first])[0]
    for (const wanted of [openKey, focusKey]) {
      const index = oldLine(wanted)
      if (index < first || startOf(old.ends, index) >= old.top + old.height) continue
      from = index
      key = wanted!
      break
    }
    const to = key === undefined ? undefined : lineOf.get(key)
    const node = ref.current!
    if (to !== undefined) {
      node.scrollTop = Math.max(0, startOf(ends, to) - (startOf(old.ends, from) - old.top))
      previous.current.top = node.scrollTop
      measure()
    }
    // A tile drawn on another line is a new element, so a keyboard on it would fall back to the page.
    const lost = control.current?.dataset.focusKey
    if (lost && !control.current?.isConnected && document.activeElement === document.body) {
      [...node.querySelectorAll<HTMLElement>("[data-focus-key]")].find((element) => element.dataset.focusKey === lost)?.focus({ preventScroll: true })
    }
  })

  const top = Math.max(0, Math.min(view?.top ?? 0, total - (view?.height ?? 0)))
  const start = Math.max(0, lineAt(ends, top) - 1)
  const end = Math.min(lines.length, lineAt(ends, top + (view?.height ?? 0)) + 2)
  const shown = React.useMemo(() => {
    // Before the first measurement nothing is drawn. A window without a layout, as in a check outside a browser, draws all.
    if (!view) return []
    if (view.empty) return lines.map((_, index) => index)
    const indexes = new Set<number>()
    for (let i = start; i < end; i++) indexes.add(i)
    for (const key of [focusKey, openKey]) {
      const index = key === undefined ? undefined : lineOf.get(key)
      if (index === undefined) continue
      // The lines on both sides are drawn too, so Tab goes on in order from a row that is out of the window.
      for (let i = Math.max(0, index - 1); i <= Math.min(lines.length - 1, index + 1); i++) indexes.add(i)
    }
    return [...indexes].sort((a, b) => a - b)
  }, [lines, lineOf, start, end, focusKey, openKey, view === null, view?.empty])

  const scrollTo = React.useCallback((key: string) => {
    const index = lineOf.get(key)
    if (index === undefined || !ref.current) return false
    ref.current.scrollTop = index > 0 ? ends[index - 1] : 0
    setFocusKey(key)
    measure()
    return true
  }, [ends, lineOf, measure])

  return { ref, measure, shown, startOf: (index: number) => index > 0 ? ends[index - 1] : 0, total, scrollTo }
}
