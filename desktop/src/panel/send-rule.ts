// Which routes a request's Send offers. It imports nothing, so the root tests check it on every case directly.
//
// A request offers Send only when it was kept with what it was made from (ask), so the engine can render it again for
// its sha256, and only to an agent the engine said may take it whose route reads ready. Antigravity is excluded even
// from stale route data. The eligible route used last comes first, so it names the split button.
export type SendRoute = { agent: string; label: string; route: string; state: string; model: string | null }

export function sendRoutes(request: { ask?: object; sendable?: readonly string[] }, routes: readonly SendRoute[] | null, recentRoutes: readonly string[] = []): SendRoute[] {
  if (!request.ask || !request.sendable?.length || !routes) return []
  const offered = routes.filter((r) => r.agent !== "antigravity" && r.route !== "antigravity" && r.state === "ready" && request.sendable!.includes(r.agent))
  const latest = recentRoutes.find((route) => offered.some((r) => r.route === route))
  const last = offered.findIndex((r) => r.route === latest)
  return last > 0 ? [offered[last], ...offered.slice(0, last), ...offered.slice(last + 1)] : offered
}

// The Send menu lists every route with its state once a request offers Send at all: the offered ones first, in the
// button's order, then a route that is off, then one the request may not go to. Only a ready one can be picked.
export type MenuRoute = SendRoute & { status: "ready" | "off" | "not offered"; last: boolean }

export function sendMenu(request: { ask?: object; sendable?: readonly string[] }, routes: readonly SendRoute[] | null, recentRoutes: readonly string[] = []): MenuRoute[] {
  const offered = sendRoutes(request, routes, recentRoutes)
  if (!offered.length) return []
  const others = routes!.filter((r) => r.agent !== "antigravity" && r.route !== "antigravity" && !offered.includes(r)).map((r): MenuRoute => ({ ...r, status: request.sendable!.includes(r.agent) ? "off" : "not offered", last: false }))
  return [...offered.map((r): MenuRoute => ({ ...r, status: "ready", last: r === offered[0] && recentRoutes.includes(r.route) })), ...others.filter((r) => r.status === "off"), ...others.filter((r) => r.status === "not offered")]
}

// The draft list names a Send's route by its id; people read the agent's name.
const ROUTE_LABELS: Record<string, string> = { codex: "Codex", grok: "Grok Build", "claude-code": "Claude Code", antigravity: "Antigravity" }
export const routeLabel = (route: string) => ROUTE_LABELS[route] ?? route
