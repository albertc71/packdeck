// How the panel's one notice line takes in what a background read reports while an action runs: both are kept, the action's own
// first, and an empty part adds nothing. It imports nothing, so the root tests check it directly.
export function joinNotices(...parts: readonly (string | undefined)[]): string {
  return parts.filter((part): part is string => Boolean(part)).join("\n")
}
