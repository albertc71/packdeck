// Whether a panel request starts work that can run a program of its own, which can outlive the engine process if
// that process stops: the routes check and a Claude Code Send run Claude Code, an Antigravity Send runs agy, a link
// import may run git, and hook tests and guardrail verification run the tested hook command. A sign-in, and a Send
// through a Packdeck sign-in, are calls the engine process makes itself and end with it. The desktop main process and
// the engine process both decide by this, so a route or request that starts a program must be counted here.
export function startsProgram(name: string, input: unknown): boolean {
  if (name === "packdeck.routes" || name === "packdeck.draft.import" || name === "packdeck.hook.test" || name === "packdeck.hook.guardrail.verify") return true;
  const { agent, route } = (input ?? {}) as { agent?: unknown; route?: unknown };
  // A code route may choose Claude Code, which its Send's input does not name.
  return (name === "packdeck.send" && (agent === "claude" || route !== undefined))
    || (name === "packdeck.send" && agent === "antigravity")
    || ((name === "packdeck.ask.send" || name === "packdeck.plan.send" || name === "packdeck.organize.send") && agent === "claude");
}
