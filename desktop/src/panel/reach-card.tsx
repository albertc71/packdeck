import type { ReachCard } from "../../../src/checks"

// What the folded Safety check says, so a combined risk is never behind a press.
export const reachNote = (reach: ReachCard) => reach.trifecta ? "Combined risk" : reach.lines.length ? "Things to know" : "Nothing found"

export function CapabilityReach({ reach, scope }: { reach: ReachCard; scope: string }) {
  const examples = [reach.shell, reach.files, reach.privateData, reach.untrustedContent, reach.network, reach.unpinned]
    .flatMap((group) => group.examples)
  return (
    <div role="group" aria-label="Capability reach" className="grid gap-2 [overflow-wrap:anywhere]">
      {reach.trifecta ? (
        <p className="rounded-lg bg-warning-soft px-3 py-2.5 text-warning-foreground">
          <strong>Combined risk.</strong> Private data, content other people control, and network access appear together. Someone could use that content to trick an agent into sending private data out.
        </p>
      ) : null}
      {reach.lines.length ? (
        <ul className="grid list-disc gap-1 pl-4 text-foreground">
          {reach.lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : <p className="text-foreground">No signs of private data, outside content, network access or floating references appeared in this check.</p>}
      <p>{scope} Packdeck did not run anything. This cannot tell you everything the code might do and does not grant approval.</p>
      {examples.length > 0 ? (
        <details>
          <summary className="cursor-pointer rounded-sm font-medium hover:text-foreground">Example clues and where they appear</summary>
          <ul className="mt-1.5 grid list-disc gap-1 pl-4">
            {examples.map(({ what, file, line }, index) => (
              <li key={index}><code className="font-mono text-xs">{file}{line === null ? "" : `:${line}`}</code> · {what}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  )
}
