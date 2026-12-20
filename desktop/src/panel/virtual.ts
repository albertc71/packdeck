import * as React from "react"
import {
  agentStatusText, NO_READER_NOTE, readerless, SHARED_FOLDER_WARNING, sharedSwitchText, skillSwitchText,
  type CatalogSkill, type DuplicateStatus, type HarnessSkillState,
} from "./model"

const gap = 12
const paddingX = 18
const paddingY = 14
const minColumn = 285

export function movesSharedFolder(state: HarnessSkillState) {
  return state.status === "on" && state.mode === "quarantine" && state.detail?.startsWith("Moves shared folder")
}

type TextWidth = (text: string, size: number, weight?: number) => number
type Box = [width: number, height: number]

const approximateWidth: TextWidth = (text, size) => text.length * (size === 14 ? 9 : 7)

function fontWidths(context: CanvasRenderingContext2D, family: string): TextWidth {
  const cache = new Map<string, number>()
  return (text, size, weight = 400) => {
    const key = `${size}/${weight}/${text}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    context.font = `${weight} ${size}px ${family}`
    const width = context.measureText(text).width
    cache.set(key, width)
    return width
  }
}

// Each flex line is only as tall as its tallest child. In particular, badges are shorter than buttons.
function wrappedHeight(width: number, boxes: Box[], spacing: number) {
  let used = 0, line = 0, height = 0
  for (const [w, h] of boxes) {
    if (used && used + w > width) {
      height += line + spacing
      used = line = 0
    }
    used += w + spacing
    line = Math.max(line, h)
  }
  return height + line
}

function warningHeight(width: number, text: TextWidth, message = SHARED_FOLDER_WARNING) {
  // The icon and its gap take 16px on every line of the adjacent text block.
  let line = "", lines = 1
  for (const word of message.split(" ")) {
    const span = Math.max(1, width - 16)
    const next = line ? `${line} ${word}` : word
    if (text(word, 11) > span) {
      lines += Math.ceil(text(word, 11) / span) - (line ? 0 : 1)
      line = ""
    } else if (line && text(next, 11) > span) {
      lines++
      line = word
    } else line = next
  }
  return lines * 16
}

function agentBox(item: CatalogSkill, state: HarnessSkillState, labels: Record<string, string>, text: TextWidth): Box {
  const name = labels[state.harness] ?? state.harness
  const status = agentStatusText(state.status)
  if (item.installed && state.canToggle) {
    // The button's borders, padding, icon and gap add 30px to its medium-weight label, and a warning icon 16px more.
    const warning = movesSharedFolder(state) ? 16 : 0
    return [30 + warning + text(state.status === "on" ? name : `${name} ${status}`, 11, 500), 24]
  }
  const suffix = item.kept.includes(state.harness) ? "kept on" : state.status === "on" ? "" : status
  return [26 + text(name, 11) + (state.canToggle ? 0 : 16) + (suffix ? 4 + text(suffix, 11) : 0), 20]
}

function sourceBoxes(item: CatalogSkill, width: number, text: TextWidth, duplicate?: DuplicateStatus): Box[] {
  const boxes: Box[] = [[Math.min(width, 20 + text(item.sourceLabel, 12)), 16]]
  const badge = (label: string) => boxes.push([18 + text(label, 12, 500), 20])
  if (item.system) badge("System")
  const shared = item.canToggle && sharedSwitchText(item.packId, item.copies, item.reach)
  if (shared) badge(shared)
  if (item.quarantined) badge("Quarantined")
  if (item.isSymlink) badge("Linked")
  if (duplicate?.status === "active-duplicate") badge("Duplicate load")
  else if (duplicate?.status === "shadowed") badge("Shadowed")
  else if (duplicate?.status === "symlink-alias") badge("Symlink alias")
  if (item.pack.builtWithAi) badge("Built with AI")
  return boxes
}

export const selectionWidth = 40

function rowLayout(
  catalog: CatalogSkill[],
  width: number,
  grid: boolean,
  labels: Record<string, string>,
  text: TextWidth,
  skillDuplicates?: Map<string, DuplicateStatus>,
) {
  // Cards have independent switches. The table must reserve the widest one plus the compact Test button, and both 12px cell insets.
  const compactTestWidth = 28 + text("Test", 12, 500) + 6
  const controlWidth = (item: CatalogSkill) => 32 + 6 + text(skillSwitchText(item), 12, 500)
  const switchWidth = grid ? 0 : 24 + Math.ceil(catalog.reduce((max, item) => Math.max(max, controlWidth(item) + compactTestWidth), 0))
  const agentWidth = Math.max(1, Math.floor(grid ? width - 28 : width * 0.4 - 16))
  const infoWidth = Math.max(1, Math.floor(grid ? width - 28 : width * 0.6 - selectionWidth - switchWidth - 16))
  let height = 1, warning = 0
  for (const item of catalog) {
    const badges = item.states.map((state) => agentBox(item, state, labels, text))
    if (item.crew) {
      const width = 26 + text(item.crew.text, 11)
      badges.push([Math.min(agentWidth, width), width > agentWidth ? 4 + warningHeight(agentWidth - 10, text, item.crew.text) : 20])
    }
    if (grid) {
      badges.push([28 + text("Test in terminal", 11, 500), 24])
    }
    let agents = wrappedHeight(agentWidth, badges, 4)
    if (item.crew?.warning) agents += 4 + warningHeight(agentWidth, text, item.crew.warning)
    if (item.installed && readerless(item)) agents += 4 + warningHeight(agentWidth, text, NO_READER_NOTE)
    if (item.states.some(movesSharedFolder)) {
      warning ||= warningHeight(agentWidth, text)
      agents += 4 + warning
    }
    const info = sourceBoxes(item, infoWidth, text, skillDuplicates?.get(item.key))
    const title = text(item.name, 14, 600)
    const tags = item.tags.map<Box>((tag) => [14 + text(tag, 11, 500), 20])
    const tagHeight = wrappedHeight(infoWidth, tags, 4)
    // Reserve descriptions before their reads finish. Only the complete height of one skill can set the maximum.
    if (grid) {
      const header = title > infoWidth - 16 - 2 * 8 - controlWidth(item) ? 40 : 20
      info.push([26 + text(item.tags.length ? "Edit tags" : "Tag", 12, 500), 24])
      const metadata = wrappedHeight(infoWidth, info, 6)
      height = Math.max(height, 28 + header + 36 + 3 * 6 + 9 + metadata + (tagHeight ? tagHeight + 6 : 0) + agents)
    } else {
      info.unshift([Math.min(infoWidth, title), title > infoWidth ? 40 : 20])
      if (tags.length) {
        const tagWidth = tags.reduce((sum, [width]) => sum + width, 4 * (tags.length - 1))
        info.push([Math.min(infoWidth, tagWidth), tagHeight])
      }
      height = Math.max(height, 18 + Math.max(wrappedHeight(infoWidth, info, 6) + 18, agents))
    }
  }
  return { height, switchWidth }
}

export function useVirtualRows(
  catalog: CatalogSkill[],
  items: CatalogSkill[],
  grid: boolean,
  filters: string,
  labels: Record<string, string>,
  readerKey?: string,
  skillDuplicates?: Map<string, DuplicateStatus>,
) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [textWidth, setTextWidth] = React.useState<TextWidth>(() => approximateWidth)
  const [view, setView] = React.useState<{ width: number; height: number; top: number } | null>(null)
  const [focusKey, setFocusKey] = React.useState<string>()
  const control = React.useRef<HTMLElement | null>(null)
  const previous = React.useRef<{
    items: CatalogSkill[]; columns: number; stride: number; height: number; top: number; bottom: number
  } | null>(null)
  const measure = React.useCallback(() => {
    if (!ref.current) return
    const { clientWidth: width, clientHeight: height, scrollTop: top } = ref.current
    setView((old) => old && old.width === width && old.height === height && old.top === top ? old : { width, height, top })
  }, [])

  React.useLayoutEffect(() => {
    // jsdom reports an error for getContext even when the caller handles a null result.
    if (typeof CanvasRenderingContext2D === "undefined") return
    const context = document.createElement("canvas").getContext("2d")
    if (!context) return
    const node = ref.current!
    const refresh = () => {
      const widths = fontWidths(context, getComputedStyle(node).fontFamily)
      setTextWidth(() => widths)
    }
    refresh()
    // A web font can replace the fallback without resizing the scroll container.
    document.fonts?.addEventListener("loadingdone", refresh)
    return () => document.fonts?.removeEventListener("loadingdone", refresh)
  }, [])

  React.useLayoutEffect(() => {
    const node = ref.current!
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure)
    observer?.observe(node)
    if (!observer) window.addEventListener("resize", measure)
    // A disabled button can blur to body until run restores it. Only a new focus destination replaces its pin.
    const focus = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element) || target === document.body) return
      control.current = node.contains(target) ? target.closest<HTMLElement>("[data-focus-key]") : null
      if (target.closest('[role="dialog"]')) return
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
    previous.current = null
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
  const { height, switchWidth } = React.useMemo(() => measured
    ? rowLayout(catalog, rowWidth, grid, labels, textWidth, skillDuplicates)
    : { height: 1, switchWidth: 80 }, [catalog, rowWidth, grid, labels, textWidth, measured, skillDuplicates])
  const stride = height + (grid ? gap : 0)
  const total = Math.max(0, count * stride - (grid ? gap : 0))
  React.useLayoutEffect(() => {
    if (!view || noLayout) return
    const old = previous.current
    previous.current = { items, columns, stride, height, top: view.top, bottom: view.top + view.height }
    if (!old || (old.columns === columns && old.stride === stride)) return

    // A shorter table may already have clamped scrollTop. Anchor against the last committed viewport.
    const node = ref.current!
    const first = Math.max(0, Math.floor((old.top - paddingY + old.stride - old.height) / old.stride))
    let anchor = first * old.columns
    for (const key of [readerKey, focusKey]) {
      if (!key) continue
      const index = old.items.findIndex((item) => item.key === key)
      if (index >= anchor && paddingY + Math.floor(index / old.columns) * old.stride < old.bottom) {
        anchor = index
        break
      }
    }
    const next = items.findIndex((item) => item.key === old.items[anchor]?.key)
    if (next >= 0) {
      const offset = old.top - paddingY - Math.floor(anchor / old.columns) * old.stride
      const target = paddingY + Math.floor(next / columns) * stride + Math.min(offset, height - 1)
      node.scrollTop = Math.max(0, Math.min(target, total + 2 * paddingY - view.height))
      // During a sidebar transition measure can already see the next width.
      previous.current.top = node.scrollTop
      previous.current.bottom = previous.current.top + node.clientHeight
      measure()
    }

    // Moving a card to a different row parent remounts even a keyed control.
    const key = control.current?.dataset.focusKey
    if (old.columns !== columns && key && !control.current?.isConnected && document.activeElement === document.body) {
      const replacement = [...node.querySelectorAll<HTMLElement>("[data-focus-key]")].find((el) => el.dataset.focusKey === key)
      replacement?.focus({ preventScroll: true })
    }
  })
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
  return { ref, measure, rows, count, columns, height, stride, total, switchWidth }
}
