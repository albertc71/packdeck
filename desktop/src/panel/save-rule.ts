// When AI Studio's Save may be pressed. It imports nothing, so the root tests check it on every case directly.
//
// Save keeps what the last check covered: a build keeps every file it holds; an import or a mix keeps the choices that
// were last checked. So Save is offered only on a checks report that exists, holds no blocker and, for an import or a
// mix, covers exactly the choices now ticked. The engine refuses a blocked save as well; this keeps the button honest.
export type SaveKind = "build" | "import" | "mix"

export function saveAllowed(kind: SaveKind, report: { blocked: boolean } | null, checked: readonly string[] | null, chosen: readonly string[]): boolean {
  if (report === null || report.blocked) return false
  if (kind === "build") return true
  return checked !== null && checked.length === chosen.length && chosen.every((code) => checked.includes(code))
}
