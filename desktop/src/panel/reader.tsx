// Skill Reader: a skill's files, switch and profiles beside the chosen file, rendered or raw.
import * as React from "react"

import { CopyIcon, FileIcon, PlusIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Toggle } from "@/components/ui/toggle"

import { frontMatter, grokOnly, inProfile, installedPackInfo, packTitle } from "./model"
import { usePanel } from "./panel-state"
import { Cap, PanelSwitch } from "./parts"

// Inline Markdown: code, bold, italic, and links shown as text with their address, since the panel opens no pages.
function inline(value: string): React.ReactNode[] {
  const out: React.ReactNode[] = []
  let last = 0
  for (const match of value.matchAll(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g)) {
    out.push(value.slice(last, match.index))
    const token = match[0], key = out.length
    if (token.startsWith("`")) out.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith("**")) out.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith("*")) out.push(<em key={key}>{token.slice(1, -1)}</em>)
    else out.push(`${token.slice(1, token.indexOf("]"))} (${token.slice(token.indexOf("(") + 1, -1)})`)
    last = match.index! + token.length
  }
  out.push(value.slice(last))
  return out
}

// The subset of Markdown skill files use: headings, paragraphs, lists and fenced code.
function markdown(text: string): React.ReactNode[] {
  const { description, lines } = frontMatter(text)
  const blocks: React.ReactNode[] = []
  if (description) blocks.push(<div key="lead" className="lead mb-3.5 border-b pb-2.5 text-[12.5px] text-muted-foreground">{description}</div>)
  type List = { tag: "ul" | "ol"; items: string[] }
  let paragraph: string[] = [], list = null as List | null, pre = null as string[] | null
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={blocks.length}>{inline(paragraph.join(" "))}</p>); paragraph = [] } }
  const flushList = () => {
    if (!list) return
    const List = list.tag
    blocks.push(<List key={blocks.length}>{list.items.map((item, i) => <li key={i}>{inline(item)}</li>)}</List>)
    list = null
  }
  const flush = () => { flushParagraph(); flushList() }
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flush()
      if (pre) { blocks.push(<pre key={blocks.length}>{pre.map((item) => `${item}\n`).join("")}</pre>); pre = null } else pre = []
      continue
    }
    if (pre) { pre.push(line); continue }
    if (!line.trim()) { flush(); continue }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      flush()
      const Heading = `h${heading[1].length}` as "h1"
      blocks.push(<Heading key={blocks.length}>{inline(heading[2])}</Heading>)
      continue
    }
    const item = /^\s*(?:([-+*])\s+|(\d+)\.\s+)(.*)$/.exec(line)
    if (item) {
      flushParagraph()
      const tag = item[2] ? "ol" : "ul"
      if ((list as List | null)?.tag !== tag) { flushList(); list = { tag, items: [] } }
      ;(list as List).items.push(item[3])
      continue
    }
    flushList()
    paragraph.push(line.trim())
  }
  // An unclosed fence still shows its lines.
  flush()
  if (pre) blocks.push(<pre key={blocks.length}>{(pre as string[]).map((item) => `${item}\n`).join("")}</pre>)
  return blocks
}

const document_ = "document max-w-[640px] leading-relaxed text-sidebar-foreground [overflow-wrap:anywhere] [&_h1]:mb-1 [&_h1]:text-xl [&_h1]:font-semibold [&_h1]:text-foreground [&_:is(h2,h3,h4,h5,h6)]:mt-[18px] [&_:is(h2,h3,h4,h5,h6)]:mb-1.5 [&_:is(h2,h3,h4,h5,h6)]:text-sm [&_:is(h2,h3,h4,h5,h6)]:font-semibold [&_:is(h2,h3,h4,h5,h6)]:text-foreground [&_p]:mb-2.5 [&_:is(ul,ol)]:mb-2.5 [&_:is(ul,ol)]:pl-[22px] [&_ul]:list-disc [&_ol]:list-decimal [&_strong]:text-foreground [&_code]:rounded-[5px] [&_code]:bg-muted [&_code]:px-[5px] [&_code]:py-px [&_code]:font-mono [&_code]:text-xs [&_code]:text-foreground"
// Code blocks are boxed only in rendered Markdown; the Raw view shows the whole file unboxed.
const rendered = `${document_} [&_pre]:mb-2.5 [&_pre]:rounded-[5px] [&_pre]:bg-muted [&_pre]:px-3 [&_pre]:py-2.5 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:whitespace-pre-wrap [&_pre]:text-foreground`

export function Reader() {
  const { state, set, packFor, target, memberSkills, enabled, profiles, actions } = usePanel()
  const r = state.reader!, p = packFor(r.pack), grok = grokOnly(p), busy = state.busy
  const isMarkdown = /\.(?:md|markdown)$/i.test(state.file)
  const raw = state.mode === "raw" || !isMarkdown
  const holders = profiles.filter((q) => inProfile(q, r.pack, r.skill))
  const override = state.data?.switches.find((item) => item.packId === r.pack && item.name === r.skill)
  const copy = async () => {
    try { await navigator.clipboard.writeText(state.text ?? ""); set({ notice: "Copied" }) } catch (error) { set({ error: (error as Error)?.message || String(error) }) }
  }
  const view = `reader:${r.pack}\n${r.skill}`
  let addHere: React.ReactNode = null
  if (!grok && target && !inProfile(target, r.pack, r.skill)) {
    addHere = memberSkills(target).some((x) => x.name === r.skill)
      ? <Badge variant="warning" title={`${target.name} already holds a skill with this name`} className="h-auto max-w-full self-start whitespace-normal [overflow-wrap:anywhere]">{`Name taken in ${target.name}`}</Badge>
      : <Button variant="outline" size="sm" className="h-auto min-h-7 max-w-full self-start text-left whitespace-normal [overflow-wrap:anywhere]" disabled={busy} onClick={() => actions.addMember(r.pack, r.skill)}><PlusIcon data-icon="inline-start" />{`Add to ${target.name}`}</Button>
  }
  const info = p ? installedPackInfo(p) : null
  return (
    <>
      <div key={view} className="meta flex w-[250px] shrink-0 flex-col gap-3.5 overflow-auto *:shrink-0 border-r bg-surface p-3.5 max-[900px]:w-[210px]">
        <div>
          <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{r.skill}</h2>
          <div className="sub text-xs text-muted-foreground [overflow-wrap:anywhere]">{p ? `${packTitle(p)} · ${info ? info.compactPath : (p.author || "Skill")}` : `${r.pack} · Skill`}</div>
        </div>
        <section className="flex flex-col gap-2">
          <Cap>Files</Cap>
          <div className="flex flex-col gap-0.5">
            {state.files.map((file) => (
              <Button
                key={file}
                variant="ghost"
                size="sm"
                aria-pressed={state.file === file}
                data-focus-key={`file:${file}`}
                disabled={busy}
                className="h-auto min-h-7 justify-start py-1.5 text-left font-mono text-xs font-normal whitespace-normal text-sidebar-foreground [overflow-wrap:anywhere] aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:ring-1 aria-pressed:ring-input"
                onClick={() => actions.readFile(file)}
              >
                <FileIcon data-icon="inline-start" />{file}
              </Button>
            ))}
          </div>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>Skill switch</Cap>
          <div className="line flex items-center gap-2">
            <PanelSwitch checked={enabled(r.pack, r.skill)} label={`Switch ${r.skill}`} disabled={busy} onChange={() => actions.toggleSkill(r.pack, r.skill, r.relativePath)} />
            <span className="sub text-xs text-muted-foreground">{grok ? "Grok Build: toggles via lossless quarantine (profiles and settings stay untouched)" : override ? (override.enabled ? "Packdeck switched it on" : "Packdeck switched it off") : "No Packdeck switch: profiles decide"}</span>
          </div>
        </section>
        <section className="flex flex-col gap-2">
          <Cap>In profiles</Cap>
          <div className="flex flex-wrap gap-1.5">
            {holders.length
              ? holders.map((q) => <Badge key={q.name} variant={q.on ? "success" : "secondary"} className="h-auto max-w-full whitespace-normal [overflow-wrap:anywhere]">{`${q.name} · ${q.on ? "on" : "off"}`}</Badge>)
              : <span className="text-xs text-muted-foreground">None yet</span>}
          </div>
          {addHere}
        </section>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b px-4 py-2">
          <code className="min-w-0 truncate font-mono text-xs text-sidebar-foreground">{state.file || "No file"}</code>
          <span className="flex-1" />
          {/* Rendered and Raw are each a Tab stop, as in SCR-290's panel, joined into one segment. */}
          <div role="group" aria-label="Show the file" className="flex">
            {(["rendered", "raw"] as const).map((mode) => (
              <Toggle key={mode} variant="outline" size="sm" pressed={raw === (mode === "raw")} onPressedChange={(pressed) => { if (pressed) set({ mode }) }} data-focus-key={`mode:${mode}`} disabled={busy || !isMarkdown} className="h-6 rounded-none px-2.5 text-xs not-first:border-l-0 first:rounded-l-lg last:rounded-r-lg focus-visible:z-10">{mode === "raw" ? "Raw" : "Rendered"}</Toggle>
            ))}
          </div>
          <Button variant="outline" size="sm" disabled={busy || state.text == null} onClick={() => void copy()}><CopyIcon data-icon="inline-start" />Copy</Button>
        </div>
        <div key={`${view}\n${state.file}`} className="doc-scroll min-h-0 flex-1 overflow-auto px-7 py-[18px]">
          {state.file ? (
            raw
              ? <div className={document_}><pre className="raw m-0 font-mono text-xs whitespace-pre-wrap text-sidebar-foreground">{state.text}</pre></div>
              : <div className={rendered}>{markdown(state.text ?? "")}</div>
          ) : (
            <div className={document_}><span className="text-xs text-muted-foreground">{state.files.length ? "No file selected." : "This skill has no files to show."}</span></div>
          )}
        </div>
      </div>
    </>
  )
}
