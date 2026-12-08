// Which routes a request's Send offers. It imports nothing, so the root tests check it on every case directly.
//
// A request offers Send only when it was kept with what it was made from (ask), so the engine can render it again for
// its sha256, and only to an agent the engine said may take it (sendable: Antigravity never takes a review, nothing
// takes a revise) whose route reads ready. The route used last comes first, so it names the split button.
export type SendRoute = { agent: string; label: string; route: string; state: string; model: string | null }

export function sendRoutes(request: { ask?: object; sendable?: readonly string[] }, routes: readonly SendRoute[] | null, lastRoute?: string): SendRoute[] {
  if (!request.ask || !request.sendable?.length || !routes) return []
  const offered = routes.filter((r) => r.state === "ready" && request.sendable!.includes(r.agent))
  const last = offered.findIndex((r) => r.route === lastRoute)
  return last > 0 ? [offered[last], ...offered.slice(0, last), ...offered.slice(last + 1)] : offered
}
