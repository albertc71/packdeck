// A draft's files, read before anything is saved. They open from Create and from the Add dialog, which covers the window,
// so they stand in a dialog of their own instead of the panel beside the list.
import * as React from "react"

import { FileIcon } from "@/components/icons"
import { Button } from "@/components/ui/button"

import { CodeView } from "./code/view"
import { MEDIUM, Refusal, Sheet, SheetEnd, SMALL } from "./home-parts"
import { isMarkdown, Markdown } from "./markdown"
import { CopyButton } from "./panel-parts"
import { usePanel } from "./panel-state"

export function DraftFiles() {
  const { state, actions } = usePanel()
  const [raw, setRaw] = React.useState(false)
  const reader = state.reader
  if (!reader || !("skill" in reader)) return null
  const { file, files, text } = state
  return (
    <Sheet wide testId="draft-files" title={reader.skill} description="Read these before anything is saved." onClose={actions.closeReader}>
      <ul aria-label="Draft files" className="mt-3.5 flex list-none flex-wrap gap-1.5 p-0">
        {files.map((item) => (
          <li key={item} className="max-w-full"><Button variant={item === file ? "secondary" : "ghost"} aria-pressed={item === file} data-focus-key={`file:${item}`} className="h-auto min-h-8 max-w-full rounded-lg px-2.5 text-left font-mono text-xs font-normal whitespace-normal [overflow-wrap:anywhere]" onClick={() => actions.readDraftFile(item)}><FileIcon data-icon="inline-start" />{item}</Button></li>
        ))}
      </ul>
      <div className="mt-3.5 text-[13px]">
        {state.readerError ? <Refusal>{state.readerError}</Refusal> : text === null ? <p className="text-muted-foreground">Loading…</p> : isMarkdown(file) && !raw ? <Markdown text={text} file={file} /> : <CodeView text={text} file={file} tall />}
      </div>
      <SheetEnd>
        {isMarkdown(file) && !state.readerError ? <Button variant="ghost" className={SMALL} aria-pressed={raw} data-focus-key="draft-raw" onClick={() => setRaw(!raw)}>Raw text</Button> : null}
        <CopyButton key={file} text={state.readerError ? null : text} />
        <Button variant="outline" className={MEDIUM} onClick={actions.closeReader}>Close</Button>
      </SheetEnd>
    </Sheet>
  )
}
