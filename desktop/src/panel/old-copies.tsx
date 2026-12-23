export function OldCopies({ what, places }: { what: string; places: string[] }) {
  return (
    <div data-testid="old-copies" className="text-[13px] text-warning-foreground">
      Claude Code keeps an old copy that still holds this {what}: <span className="font-mono text-xs [overflow-wrap:anywhere]">{places.join(", ")}</span>. Remove that folder, or uninstall the plugin in Claude Code and install it again.
    </div>
  )
}
