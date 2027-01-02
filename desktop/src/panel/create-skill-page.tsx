// A draft skill's own full page, opened by pressing the skill name in Create's reply.
// Opens directly on the skill's read-only words ("When agents should use it" and "Instructions"),
// followed only by rows whose feature works today.
import * as React from "react"

import { HarnessIcon } from "@/components/harness-icons"
import { ChevronLeftIcon, ChevronRightIcon, EllipsisIcon } from "@/components/icons"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"

import type { ReachCard } from "../../../src/checks"
import { packShortName } from "../../../src/draft-title"
import { MEDIUM, MENU, MENU_ITEM, ScreenHeading } from "./home-parts"
import { DiffCard } from "./improve-diff"
import { count, frontMatter, request } from "./model"
import { Code, CopyButton, StateBox } from "./panel-parts"
import { CapabilityReach, reachNote } from "./reach-card"

export type DraftFinding = {
  rule: string
  severity: "blocker" | "warning"
  file: string | null
  line: number | null
  message: string
  blocking?: boolean
  source?: "ai"
}

export type DraftChecks = {
  findings: DraftFinding[]
  aiFindings: DraftFinding[]
  blockers: number
  warnings: number
  blocked: boolean
  reach?: ReachCard
  compatibility?: { agents: Array<{ agent: string; label: string; works: "yes" | "partial" | "no" }> }
  aiCompatibility: Array<{ agent: string; works: "yes" | "partial" | "no"; notes: string }>
}

const WORKS: Record<"yes" | "partial" | "no", string> = {
  yes: "Works",
  partial: "Partly",
  no: "Does not work",
}

function DisclosureRow({
  id,
  title,
  note,
  open,
  onToggle,
  children,
}: {
  id: string
  title: string
  note?: React.ReactNode
  open: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  const bodyId = React.useId()
  return (
    <section data-part={id} className="border-t border-border">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? bodyId : undefined}
          data-focus-key={`create-part:${id}`}
          onClick={onToggle}
          className="flex min-h-[46px] w-full items-center gap-2.5 rounded-lg text-left text-sm font-medium text-foreground outline-none hover:text-brand-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand"
        >
          <span className="min-w-0 flex-1">{title}</span>
          {note ? <span className="max-w-[55%] shrink-0 truncate text-[13px] font-normal text-muted-foreground">{note}</span> : null}
          <ChevronRightIcon aria-hidden="true" className={`size-4 shrink-0 text-muted-foreground transition-transform duration-150 ${open ? "rotate-90" : ""}`} />
        </button>
      </h3>
      {open ? <div id={bodyId} className="grid grid-cols-[minmax(0,1fr)] gap-2.5 pb-4 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{children}</div> : null}
    </section>
  )
}

export function CreateSkillPage({
  id,
  draft,
  checks,
  busy,
  open: isDraftOpen,
  canSave,
  compared,
  initialParts = [],
  onCompared,
  onBack,
  onSave,
  onAsk,
  onCancelDraft,
  onDeleteDraft,
}: {
  id: string
  draft: any
  checks: DraftChecks | null
  busy: boolean
  open: boolean
  canSave: boolean
  compared: boolean
  initialParts?: string[]
  onCompared: (hash: string | null) => void
  onBack: () => void
  onSave: () => void
  onAsk: (input: Record<string, unknown>) => void
  onCancelDraft: () => void
  onDeleteDraft: () => void
}) {
  const preview = draft?.preview ?? draft
  const name: string = preview?.name || (draft?.packId ? packShortName(draft.packId) : "") || "Draft"
  const description: string = preview?.description || ""
  const [files, setFiles] = React.useState<string[]>([])
  const [activeFile, setActiveFile] = React.useState<string>("")
  const [skillFileText, setSkillFileText] = React.useState<string | null>(null)
  const [activeText, setActiveText] = React.useState<string | null>(null)
  const [readError, setReadError] = React.useState("")
  const [openParts, setOpenParts] = React.useState<string[]>(initialParts)

  const togglePart = (partId: string) =>
    setOpenParts((current) => (current.includes(partId) ? current.filter((item) => item !== partId) : [...current, partId]))

  const previewHash = preview?.hash ?? ""
  React.useEffect(() => {
    let live = true
    setReadError("")
    void (async () => {
      try {
        const listed = (await request("packdeck.draft.read", { id })) as { files: string[] }
        const list = listed.files ?? []
        const skillPath = list.find((f) => /(?:^|\/)SKILL\.md$/.test(f)) ?? list[0] ?? ""
        if (!live) return
        setFiles(list)
        setActiveFile(skillPath)
        if (skillPath) {
          const read = (await request("packdeck.draft.read", { id, file: skillPath })) as { text?: string }
          if (!live) return
          const content = read.text ?? ""
          setSkillFileText(content)
          setActiveText(content)
        } else {
          setSkillFileText("")
          setActiveText("")
        }
      } catch (error) {
        if (live) setReadError((error as Error)?.message || String(error))
      }
    })()
    return () => { live = false }
  }, [id, previewHash])

  const selectFile = (file: string) => {
    setActiveFile(file)
    setActiveText(null)
    void request("packdeck.draft.read", { id, file }).then(
      (res: { text?: string }) => setActiveText(res.text ?? ""),
      (error: unknown) => setReadError((error as Error)?.message || String(error)),
    )
  }

  const parsed = React.useMemo(() => frontMatter(skillFileText ?? ""), [skillFileText])
  const whenText = parsed.description || description
  const instructionsText = parsed.lines.join("\n").trim() || (skillFileText ?? "").trim()

  const findings = React.useMemo(
    () => (checks ? [...checks.findings, ...checks.aiFindings.map((f) => ({ ...f, source: "ai" as const }))] : []),
    [checks],
  )
  const findingFiles = React.useMemo(() => [...new Set(findings.map((f) => f.file ?? ""))], [findings])

  const safetyNote = !checks
    ? undefined
    : checks.blocked
      ? count(checks.blockers, "blocker")
      : checks.reach
        ? reachNote(checks.reach)
        : checks.warnings > 0
          ? count(checks.warnings, "warning")
          : "Nothing found"

  const compatAgents = checks?.compatibility?.agents ?? []
  const worksCount = compatAgents.filter((a) => a.works === "yes").length
  const compatNote = compatAgents.length
    ? worksCount === compatAgents.length
      ? `All ${compatAgents.length}`
      : `${worksCount} of ${compatAgents.length}`
    : undefined

  return (
    <div className="mx-auto w-[min(720px,calc(100%-64px))] max-[700px]:w-[calc(100%-32px)] pt-[26px] pb-12" data-testid="create-skill-page">
      <button
        type="button"
        onClick={onBack}
        data-focus-key="skill-page-back"
        className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-sm font-medium text-sidebar-foreground outline-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-brand"
      >
        <ChevronLeftIcon className="size-[17px]" />
        Create
      </button>

      <div className="mt-3.5 flex flex-wrap items-center gap-2">
        <ScreenHeading className="mr-auto text-2xl">{name}</ScreenHeading>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon" className="size-9 rounded-[9px]" aria-label="More options" data-focus-key="skill-page-more" />
            }
          >
            <EllipsisIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={MENU}>
            {isDraftOpen ? (
              <>
                <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => onAsk({ review: "security" })}>
                  AI security review
                </DropdownMenuItem>
                <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => onAsk({ review: "compatibility" })}>
                  AI compatibility review
                </DropdownMenuItem>
                {checks && checks.findings.length > 0 ? (
                  <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={() => onAsk({ fix: true })}>
                    Fix findings
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem className={MENU_ITEM} disabled={busy} onClick={onCancelDraft}>
                  Cancel draft
                </DropdownMenuItem>
              </>
            ) : null}
            <DropdownMenuItem className={MENU_ITEM} variant="destructive" disabled={busy} onClick={onDeleteDraft}>
              Delete draft
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {isDraftOpen ? (
          checks?.blocked ? (
            <Button variant="brand" className={MEDIUM} disabled={busy || !checks.findings.length} onClick={() => onAsk({ fix: true })}>
              Fix it
            </Button>
          ) : (
            <Button variant="brand" className={MEDIUM} data-focus-key="save-draft" disabled={busy || !canSave || !compared} onClick={onSave}>
              Save to Library
            </Button>
          )
        ) : null}
      </div>

      {checks?.blocked ? (
        <StateBox
          tone="bad"
          title={checks.findings.find((f) => f.severity === "blocker")?.message ?? "Cannot be saved yet"}
          detail={
            (() => {
              const first = checks.findings.find((f) => f.severity === "blocker")
              return first?.file ? `${first.file}${first.line ? `, line ${first.line}` : ""}` : "Fix the blocker before saving."
            })()
          }
        />
      ) : null}

      {readError ? <StateBox tone="bad" title="Could not read the draft" detail={readError} /> : null}

      <div className="mt-6">
        <div className="mb-[7px] text-[13px] font-[550] text-foreground">When agents should use it</div>
        <div
          data-testid="skill-page-when"
          className="rounded-[10px] border border-input bg-background px-3 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
        >
          {whenText || (skillFileText === null ? "Loading…" : "No description written.")}
        </div>
      </div>

      <div className="mt-[22px]">
        <div className="mb-[7px] text-[13px] font-[550] text-foreground">Instructions</div>
        <div
          data-testid="skill-page-instructions"
          className="rounded-[10px] border border-input bg-background px-3 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"
        >
          {skillFileText === null ? "Loading…" : instructionsText || "No instructions written."}
        </div>
      </div>

      {isDraftOpen && draft?.improvedFrom && previewHash ? (
        <div className="mt-6">
          <DiffCard id={id} hash={previewHash} onShown={onCompared} />
        </div>
      ) : null}

      <div className="mt-6">
        {checks ? (
          <DisclosureRow
            id="safety-check"
            title="Safety check"
            note={safetyNote}
            open={openParts.includes("safety-check")}
            onToggle={() => togglePart("safety-check")}
          >
            {checks.reach ? (
              <CapabilityReach reach={checks.reach} scope="This check reads everything scanned in the draft." />
            ) : null}
            {findings.length ? (
              <div className="flex flex-col gap-2">
                {findingFiles.map((file) => (
                  <div key={file} className="rounded-lg border border-border px-3 py-2 text-[13px]">
                    <div className="font-mono text-xs font-semibold text-foreground">{file || "Whole draft"}</div>
                    <ul className="m-0 mt-1.5 flex list-none flex-col gap-1.5 p-0">
                      {findings.filter((f) => (f.file ?? "") === file).map((f, index) => (
                        <li key={index} className="flex flex-wrap items-baseline gap-1.5 text-foreground">
                          <Badge variant={f.severity === "blocker" && f.blocking !== false ? "warning" : "secondary"} className="text-xs">
                            {f.severity === "blocker" ? (f.blocking === false ? "Blocker, not chosen" : "Blocker") : "Warning"}
                          </Badge>
                          {f.line ? <span className="font-mono text-xs text-muted-foreground">{`line ${f.line}`}</span> : null}
                          <span className="font-mono text-xs text-muted-foreground">{f.rule}</span>
                          {f.source === "ai" ? <Badge variant="brand" className="text-xs">AI review</Badge> : null}
                          <span className="basis-full text-[13px]">{f.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ) : !checks.reach ? (
              <p className="text-foreground">Nothing found.</p>
            ) : null}
          </DisclosureRow>
        ) : null}

        {compatAgents.length || checks?.aiCompatibility?.length ? (
          <DisclosureRow
            id="works-in"
            title="Works in"
            note={compatNote}
            open={openParts.includes("works-in")}
            onToggle={() => togglePart("works-in")}
          >
            {compatAgents.length ? (
              <ul className="m-0 grid list-none gap-1.5 p-0">
                {compatAgents.map((agent) => (
                  <li key={agent.agent} className="flex min-h-9 items-center gap-2.5 text-sm text-foreground">
                    <HarnessIcon harness={agent.agent} className="size-[18px] shrink-0" />
                    <span className="min-w-0 flex-1">{agent.label}</span>
                    <span className="text-[13px] text-muted-foreground">{WORKS[agent.works]}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {checks?.aiCompatibility?.length ? (
              <ul className="m-0 ml-4 list-disc text-[13px] text-foreground">
                {checks.aiCompatibility.map((item) => (
                  <li key={item.agent}>{`AI review, ${item.agent}: ${WORKS[item.works]}. ${item.notes}`}</li>
                ))}
              </ul>
            ) : null}
          </DisclosureRow>
        ) : null}

        {files.length > 0 ? (
          <DisclosureRow
            id="files"
            title="Files and source"
            note={count(files.length, "file")}
            open={openParts.includes("files")}
            onToggle={() => togglePart("files")}
          >
            {files.length > 1 ? (
              <div className="flex flex-wrap gap-1.5">
                {files.map((file) => (
                  <Button
                    key={file}
                    type="button"
                    size="sm"
                    variant={file === activeFile ? "secondary" : "outline"}
                    className="h-8 font-mono text-xs"
                    onClick={() => selectFile(file)}
                  >
                    {file}
                  </Button>
                ))}
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs text-foreground">{activeFile}</span>
              <CopyButton key={activeFile} text={activeText} label="Copy file" />
            </div>
            {activeText !== null ? <Code>{activeText}</Code> : <p>Loading…</p>}
          </DisclosureRow>
        ) : null}
      </div>
    </div>
  )
}
