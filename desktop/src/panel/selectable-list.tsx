// Clean, searchable long list with Select all and 5-row initial fold.
// Select all only toggles non-code choices and never approves hooks or tool servers.
import * as React from "react"

import { SearchIcon } from "@/components/icons"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"

import { toggleSelectAll, visibleListItems, type SelectableListItem } from "./create-rules"

export type SelectableRow = SelectableListItem & {
  tagPill?: boolean
  note?: string
}

export function SelectableList({
  items,
  selectedIds,
  onChange,
  disabled = false,
  initialCount = 5,
  searchPlaceholder = "Find a skill",
  ariaLabel,
}: {
  items: readonly SelectableRow[]
  selectedIds: readonly string[]
  onChange: (nextIds: string[]) => void
  disabled?: boolean
  initialCount?: number
  searchPlaceholder?: string
  ariaLabel: string
}) {
  const [query, setQuery] = React.useState("")
  const [expanded, setExpanded] = React.useState(false)

  const { matched, visible, hiddenCount } = React.useMemo(
    () => visibleListItems(items, query, expanded, initialCount),
    [items, query, expanded, initialCount],
  )

  const selectedSet = React.useMemo(() => new Set(selectedIds), [selectedIds])
  const scopeItems = query.trim() ? matched : items
  const selectableScope = scopeItems.filter((item) => !item.requiresCodeApproval && !item.disabled)
  const selectedScopeCount = selectableScope.filter((item) => selectedSet.has(item.id)).length
  const allChecked = selectableScope.length > 0 && selectedScopeCount === selectableScope.length
  const someChecked = selectedScopeCount > 0 && !allChecked

  const selectAllText = query.trim()
    ? `Select all ${selectableScope.length}`
    : selectableScope.length > initialCount
      ? `Select all ${selectableScope.length}`
      : "Select all"

  const toggleOne = (item: SelectableRow, checked: boolean) => {
    if (item.requiresCodeApproval || item.disabled || disabled) return
    if (checked) {
      if (selectedSet.has(item.id)) return
      onChange([...selectedIds, item.id])
    } else {
      onChange(selectedIds.filter((id) => id !== item.id))
    }
  }

  return (
    <div role="group" aria-label={ariaLabel} className="mt-3 flex flex-col">
      {items.length > 1 ? (
        <div className="flex min-h-9 flex-wrap items-center gap-2.5 pb-1.5 text-[13px] font-[550]">
          <label className="flex cursor-pointer items-center gap-2.5">
            <Checkbox
              aria-label={selectAllText}
              checked={allChecked}
              indeterminate={someChecked}
              disabled={disabled || selectableScope.length === 0}
              className="data-checked:border-brand data-checked:bg-brand data-checked:text-white data-indeterminate:border-brand data-indeterminate:bg-brand data-indeterminate:text-white"
              onCheckedChange={() => {
                const scope = scopeItems.map((item) => item.id)
                onChange(toggleSelectAll(items, selectedIds, scope))
              }}
            />
            <span>{selectAllText}</span>
          </label>
          {items.length > initialCount ? (
            <div className="relative ml-auto flex items-center">
              <SearchIcon aria-hidden="true" className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
              <Input
                type="search"
                aria-label={searchPlaceholder}
                placeholder={searchPlaceholder}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="h-[30px] w-[180px] rounded-lg border-input bg-background pl-8 text-[13px] font-normal shadow-none"
              />
            </div>
          ) : null}
        </div>
      ) : null}

      {visible.length ? (
        <ul className="m-0 flex list-none flex-col p-0">
          {visible.map((item) => {
            const locked = Boolean(item.requiresCodeApproval || item.disabled)
            const checked = !locked && selectedSet.has(item.id)
            const labelContent = (
              <>
                {item.tagPill ? (
                  <span className="shrink-0 rounded-[7px] bg-muted px-2 py-0.5 text-[13px] font-medium text-foreground">{item.label}</span>
                ) : (
                  <b className="shrink-0 font-[550] text-foreground">{item.label}</b>
                )}
                {item.detail ? (
                  <span className={`min-w-0 flex-1 truncate text-[13px] ${item.tagPill ? "text-foreground" : "text-muted-foreground"}`} title={item.detail}>
                    {item.detail}
                  </span>
                ) : (
                  <span className="flex-1" />
                )}
                {item.extra ? <span className="ml-auto shrink-0 text-[13px] text-muted-foreground">{item.extra}</span> : null}
              </>
            )
            return (
              <li key={item.id} className="flex min-h-11 items-center gap-2.5 border-t border-border py-2 text-sm">
                {locked ? (
                  <>
                    <span className="size-4 shrink-0" aria-hidden="true" />
                    {labelContent}
                  </>
                ) : (
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                    <Checkbox
                      aria-label={item.label}
                      checked={checked}
                      disabled={disabled}
                      className="data-checked:border-brand data-checked:bg-brand data-checked:text-white"
                      onCheckedChange={(on) => toggleOne(item, Boolean(on))}
                    />
                    {labelContent}
                  </label>
                )}
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="border-t border-border py-3 text-[13px] text-muted-foreground">No matching items.</div>
      )}

      {hiddenCount > 0 ? (
        <div className="border-t border-border pt-1.5">
          <button
            type="button"
            className="-ml-2 rounded-[7px] px-2 py-1 text-[13px] font-[550] text-brand-foreground outline-none hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand"
            onClick={() => setExpanded(true)}
          >
            {`Show ${hiddenCount} more`}
          </button>
        </div>
      ) : expanded && matched.length > initialCount && !query.trim() ? (
        <div className="border-t border-border pt-1.5">
          <button
            type="button"
            className="-ml-2 rounded-[7px] px-2 py-1 text-[13px] font-[550] text-brand-foreground outline-none hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand"
            onClick={() => setExpanded(false)}
          >
            Show fewer
          </button>
        </div>
      ) : null}
    </div>
  )
}
