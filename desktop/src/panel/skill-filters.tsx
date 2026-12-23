import { XIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"

export function FilterSelect<T extends string>({ label, focusKey, value, options, onChange }: {
  label: string
  focusKey: string
  value: T
  options: Array<[T, string, number?]>
  onChange: (value: T) => void
}) {
  const active = value !== "all"
  return (
    <NativeSelect
      size="sm"
      aria-label={label}
      data-focus-key={focusKey}
      value={value}
      title={options.find(([id]) => id === value)?.[1]}
      onChange={(event) => onChange(event.target.value as T)}
      className={`min-w-0 max-w-full [&_select]:truncate [&_select]:pr-6 [&_select]:h-8 [&_select]:pl-2.5 [&_select]:text-[13px] [&_svg]:right-1.5 ${active ? "[&_select]:border-brand-border [&_select]:bg-brand-soft [&_select]:text-brand-foreground" : ""}`}
    >
      {options.map(([id, name, n]) => (
        <NativeSelectOption key={id} value={id}>{n == null ? name : `${name} (${n})`}</NativeSelectOption>
      ))}
    </NativeSelect>
  )
}

export function ClearFilters({ onClear }: { onClear: () => void }) {
  return (
    <Button variant="ghost" size="sm" className="text-[13px] text-brand-foreground" data-focus-key="clear-filters" onClick={() => {
      onClear()
      document.querySelector<HTMLInputElement>("#skills-search")?.focus()
    }}>
      <XIcon />Clear filters
    </Button>
  )
}
