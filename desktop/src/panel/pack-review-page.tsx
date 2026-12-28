// One pack's hooks and tool servers waiting for a yes, listed whole on Home so one press can answer for the list shown.
import * as React from "react"

import { BanIcon, HouseIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"

import type { PackReview, ReviewPart } from "../../../src/pack-review"
import { nameList } from "./home-model"
import { QUIET, Refusal, ScreenHeading, SMALL } from "./home-parts"
import { hookLine } from "./library-model"
import { shown as word } from "./mcp-inspector"
import { count, packTitle, request } from "./model"
import { seen } from "./panel-parts"
import { usePanel, viewOn } from "./panel-state"

export const partTitle = (part: ReviewPart) =>
  part.kind === "server" ? `Tool server, ${part.name}` : `Hook, ${hookLine({ event: part.name, matcher: part.matcher ?? "" }).replace(/^Runs /, "")}`

// What the text of the declaration and its files names. Nothing is run to find it, so absence proves nothing.
function reachOf(part: ReviewPart): { plain: string[]; warnings: string[] } {
  const { reach } = part
  const named = (group: ReviewPart["reach"]["privateData"]) => nameList([...new Set(group.examples.map((item) => item.what))])
  const never = part.refused !== null
  const starts = part.url
    ? never ? "Your agent would connect to it when it starts." : "Your agent connects to it when it starts."
    : never ? "Would start when your agent starts." : "Starts when your agent starts."
  const plain = [
    ...(part.kind === "server" ? [starts] : []),
    ...(reach.files.total ? ["Can read or change files."] : []),
    ...(reach.network.total ? ["Can use the network."] : []),
    ...(reach.untrustedContent.total ? ["Takes in content other people wrote."] : []),
  ]
  const warnings = [
    ...(reach.privateData.total ? [`Names private data: ${named(reach.privateData)}.`] : []),
    ...(reach.unpinned.total && !never ? ["Fetches code that can change after your yes."] : []),
    ...(reach.trifecta ? ["Private data, outside content and the network together can leak it."] : []),
  ]
  if (!never && !warnings.length && !reach.files.total && !reach.network.total && !reach.untrustedContent.total) plain.push(`Nothing ${plain.length ? "more " : ""}stands out in its text. It runs as you.`)
  return { plain, warnings }
}

export function PackReviewPage({ packId }: { packId: string }) {
  const { state, actions, run, parts, packFor, labels } = usePanel()
  const [review, setReview] = React.useState<PackReview | null>(null)
  const [failed, setFailed] = React.useState("")
  const [refused, setRefused] = React.useState("")
  const [unticked, setUnticked] = React.useState<ReadonlySet<string>>(new Set())
  const [moved, setMoved] = React.useState(false)
  const onScreen = React.useRef<PackReview | null>(null)
  const latest = React.useRef(0)
  const pack = packFor(packId)
  const title = pack ? packTitle(pack) : packId

  // Read again whenever what Home knows of this pack's parts moves, such as a yes given from the panel beside the page.
  const known = parts.filter((part) => part.packId === packId).map((part) => [part.id, part.hash, part.status, part.declined]).join()
  // A yes is given on the rows on screen, so a read the person did not ask for may only take rows away. One that adds,
  // changes or unrefuses a row waits until they ask to see it, and an answer overtaken by a later read is dropped.
  const read = React.useCallback((asked = false) => {
    const turn = ++latest.current
    const key = (part: ReviewPart) => `${part.id}\n${part.hash}\n${part.refused === null}`
    return request("packdeck.pack.review", { packId }).then((value) => {
      if (turn !== latest.current) return
      const next = value as PackReview
      const had = new Set(onScreen.current?.parts.map(key))
      const more = !asked && onScreen.current !== null && next.parts.some((part) => !had.has(key(part)))
      setMoved(more)
      setFailed("")
      if (more) return
      onScreen.current = next
      setReview(next)
    }, (error: unknown) => { if (turn === latest.current) setFailed((error as Error)?.message || String(error)) })
  }, [packId])
  React.useEffect(() => { void read() }, [read, known])

  const rows = review?.parts ?? []
  const allowable = rows.filter((part) => part.refused === null)
  const never = rows.length - allowable.length
  const picked = allowable.filter((part) => !unticked.has(part.id))
  const tick = (id: string, on: boolean) => setUnticked((current) => {
    const next = new Set(current)
    if (on) next.delete(id)
    else next.add(id)
    return next
  })

  // Home is shown only once the library has been read again, so it never offers a row this answer has settled.
  const decide = async (name: "packdeck.pack.allow" | "packdeck.pack.refuse", chosen: ReviewPart[], activity: string, said: string, leave: boolean) => {
    let saved = false
    await run(async () => {
      setRefused("")
      try {
        const result = await request(name, { packId, shown: rows.map(({ id, hash, refused }) => ({ id, hash, refused })), picked: chosen.map((part) => part.id) })
        saved = true
        if (!leave) await read()
        return result
      } catch (error) {
        setRefused((error as Error)?.message || String(error))
        await read(true)
        throw error
      }
    }, activity, { text: said })
    if (!saved) return
    if (leave) actions.go("profiles")
    // The pressed row is gone, so the keyboard goes back to the top of what is left.
    else if (document.activeElement === document.body) document.querySelector<HTMLElement>("#content h1")?.focus({ preventScroll: true })
  }

  return (
    <div className="mx-auto w-full max-w-[900px] px-8 pt-[26px] pb-[84px] max-[700px]:px-4 max-[700px]:pt-5" data-testid="pack-review">
      <Button variant="ghost" className={`${QUIET} mb-2.5 -ml-1 gap-1.5`} data-focus-key="pack-review-back" onClick={() => actions.go("profiles")}><HouseIcon />Home</Button>
      <ScreenHeading className="text-2xl">{!review || allowable.length ? `${title} wants to run code` : `Nothing in ${title} waits for you`}</ScreenHeading>
      {rows.length ? <p className="mt-[5px] text-muted-foreground">{[allowable.length ? `${count(allowable.length, "thing")}. Untick any you do not want.` : "", never ? `Packdeck refuses ${never}${allowable.length ? " more" : ""}.` : ""].filter(Boolean).join(" ")}</p> : null}
      {failed ? <Refusal>{failed}</Refusal> : null}
      {refused ? <Refusal>{refused}</Refusal> : null}
      {moved ? (
        <div role="alert" className="mt-3.5 flex flex-wrap items-center gap-2">
          <p className="text-[13px] font-medium text-warning-foreground">This list changed while it was open.</p>
          <Button variant="outline" className={SMALL} data-focus-key="pack-show-new" onClick={() => { setRefused(""); void read(true).then(() => document.querySelector<HTMLElement>("#content h1")?.focus({ preventScroll: true })) }}>Show the new list</Button>
        </div>
      ) : null}
      {review?.unread.map((item) => <p key={item.file} className="mt-2 text-[13px] text-warning-foreground [overflow-wrap:anywhere]">{`${item.reason.charAt(0).toUpperCase()}${item.reason.slice(1)}.`}</p>)}
      {review?.ownPlugins.length ? <p className="mt-2 text-[13px] text-warning-foreground [overflow-wrap:anywhere]">{`${nameList(review.ownPlugins.map((item) => labels[item.agent] ?? item.agent))} also loads this pack as its own plugin, which runs without your yes.`}</p> : null}
      {!review && !failed ? <p className="mt-[18px] text-muted-foreground">Reading what it runs…</p> : null}
      {rows.length ? (
        <ul aria-label={`Waiting in ${title}`} className="mt-[18px] list-none divide-y overflow-hidden rounded-xl border bg-card p-0">
          {rows.map((part) => (
            <Row key={part.id} part={part} ticked={!unticked.has(part.id)} busy={state.busy} held={moved}
              onTick={(on) => tick(part.id, on)}
              onRefuse={() => void decide("packdeck.pack.refuse", [part], `Refusing 1 in ${title}`, `Refused 1 in ${title}. It is asked again if its files change.`, false)}
              onOpen={viewOn(state.data, "inspector") ? () => (part.kind === "hook" ? actions.openHookInspector(part.id) : actions.openMcpInspector(part.id)) : null} />
          ))}
        </ul>
      ) : null}
      {allowable.length ? (
        <>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="brand" className="h-10 min-w-[220px] flex-1 rounded-[9px] px-4 font-[550]" data-focus-key="pack-allow" disabled={state.busy || moved || !picked.length}
              onClick={() => void decide("packdeck.pack.allow", picked, `Allowing ${count(picked.length, "part")} of ${title}`, `Allowed ${picked.length} in ${title}`, true)}>
              {picked.length ? `Allow ${picked.length === 1 ? "this one" : `these ${picked.length}`}` : "Nothing ticked"}
            </Button>
            <Button variant="outline" className="h-10 rounded-[9px] px-4" data-focus-key="pack-refuse-all" disabled={state.busy || moved}
              onClick={() => void decide("packdeck.pack.refuse", allowable, `Refusing ${title}`, `Refused ${allowable.length} in ${title}`, true)}>Refuse all</Button>
          </div>
          <p className="mt-3 text-[13px] text-muted-foreground">If a file changes later, you are asked again. What each can do is read from its text; nothing was run.</p>
        </>
      ) : null}
    </div>
  )
}

function Row({ part, ticked, busy, held, onTick, onRefuse, onOpen }: { part: ReviewPart; ticked: boolean; busy: boolean; held: boolean; onTick: (on: boolean) => void; onRefuse: () => void; onOpen: (() => void) | null }) {
  const [whole, setWhole] = React.useState(false)
  const { plain, warnings } = reachOf(part)
  const name = partTitle(part)
  const id = React.useId()
  // A server's program and arguments are each one word, an empty one included; a hook's command is a line as written.
  const words = part.kind === "server" && part.command ? [part.command, ...(part.args ?? [])].map(word) : [part.command ?? ""]
  const command = part.url ?? words.join(" ")
  // The program's own word is coloured, so what starts is read first. An address has none.
  const program = part.url !== undefined ? "" : part.kind === "server" ? words[0] : command.match(/^(?:"[^"]*"|'[^']*'|[^\s"'])*/)![0]
  const names = [...(part.envKeys ?? []), ...(part.headerKeys ?? [])]
  return (
    <li className="flex items-start gap-3 px-3.5 py-3.5" data-testid="pack-review-part">
      {part.refused !== null ? <BanIcon aria-hidden className="mt-0.5 size-[18px] shrink-0 text-muted-foreground" /> : <Checkbox className="mt-0.5 size-[18px] data-checked:border-brand data-checked:bg-brand data-checked:text-background dark:data-checked:bg-brand" aria-labelledby={id} checked={ticked} disabled={busy} data-focus-key={`pack-tick:${part.id}`} onCheckedChange={(on) => onTick(Boolean(on))} />}
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <h2 id={id} className="font-medium [overflow-wrap:anywhere]">{name}{part.refused !== null ? <span className="ml-2 text-[13px] font-medium text-destructive-foreground">Refused</span> : part.changed ? <span className="ml-2 text-[13px] font-medium text-warning-foreground">Changed since your yes</span> : null}</h2>
        {part.refused !== null ? <p className="text-[13px] text-destructive-foreground [overflow-wrap:anywhere]">{`Packdeck never lets this run: ${part.refused}.`}</p> : null}
        <p className="text-[13px] text-muted-foreground">{plain.join(" ")}</p>
        {warnings.length ? <p className="text-[13px] text-warning-foreground [overflow-wrap:anywhere]">{warnings.join(" ")}</p> : null}
        {command ? <pre data-testid="pack-review-command" className="mt-0.5 rounded-lg bg-secondary px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"><span className="text-brand-foreground">{seen(program)}</span>{seen(command.slice(program.length))}</pre> : null}
        {names.length ? <p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{`It is given ${nameList(names)}.`}</p> : null}
        <p className="flex flex-wrap items-baseline gap-x-3 text-xs text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{part.files.length ? part.files.map(seen).join(", ") : "No files of the pack"}</span>
          <button type="button" className="rounded-sm font-mono outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50" aria-expanded={whole} aria-label={`SHA-256 of ${name}`} onClick={() => setWhole(!whole)}>
            <span className="font-sans">SHA-256 </span><span className="[overflow-wrap:anywhere]">{whole ? part.hash : `${part.hash.slice(0, 4)}…${part.hash.slice(-4)}`}</span>
          </button>
          {onOpen ? <button type="button" className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50" aria-label={`Read ${name}`} data-focus-key={`pack-read:${part.id}`} onClick={onOpen}>Read it</button> : null}
          {part.refused === null && !ticked ? <button type="button" className="rounded-sm text-destructive-foreground underline underline-offset-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50" aria-label={`Refuse ${name}`} disabled={busy || held} onClick={onRefuse}>Refuse it</button> : null}
        </p>
      </div>
    </li>
  )
}
