// Whether a panel request starts AI work that can run a program of its own, which can outlive the engine process if
// that process stops: the routes check runs Claude Code, the Antigravity sign-in check runs Antigravity, a Send through
// Claude Code or Antigravity runs that program, and a link import may run git. A sign-in, and a Send through a
// Packdeck sign-in, are calls the engine process makes itself and end with it. The desktop main process and the engine
// process both decide by this, so a route or request that starts a program must be counted here.
export function startsProgram(name: string, input: unknown): boolean {
  if (name === "packdeck.routes" || name === "packdeck.account.antigravity" || name === "packdeck.draft.import") return true;
  const agent = (input as { agent?: unknown } | null | undefined)?.agent;
  return name === "packdeck.send" && (agent === "claude" || agent === "antigravity");
}
