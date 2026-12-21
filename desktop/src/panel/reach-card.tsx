import { Badge } from "@/components/ui/badge"
import type { ReachCard } from "../../../src/checks"
import { Cap } from "./parts"

export function CapabilityReach({ reach, scope }: { reach: ReachCard; scope: string }) {
  const examples = [reach.shell, reach.files, reach.privateData, reach.untrustedContent, reach.network, reach.unpinned]
    .flatMap((group) => group.examples)
  return (
    <section aria-label="Capability reach" className="flex flex-col gap-2 rounded-md border bg-surface p-3 text-xs [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-2">
        <Cap>Capability reach</Cap>
        <Badge variant="outline">Static clues</Badge>
      </div>
      {reach.trifecta ? (
        <p className="rounded-md border border-warning-border bg-warning-soft/60 px-2.5 py-2 text-warning-foreground">
          <strong>Combined risk.</strong> Private data, content other people control, and network access appear together. Someone could use that content to trick an agent into sending private data out.
        </p>
      ) : null}
      {reach.lines.length ? (
        <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
          {reach.lines.map((line) => <li key={line}>{line}</li>)}
        </ul>
      ) : <p>No signs of private data, outside content, network access or floating references appeared in this check.</p>}
      <p className="text-muted-foreground">{scope} Packdeck did not run anything. This cannot tell you everything the code might do and does not grant approval.</p>
      {examples.length > 0 ? (
        <details>
          <summary className="cursor-pointer font-medium">Example clues and where they appear</summary>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {examples.map(({ what, file, line }, index) => (
              <li key={index}><code className="font-mono">{file}{line === null ? "" : `:${line}`}</code> · {what}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  )
}
