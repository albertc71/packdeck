// Names each installed SKILL.md that Packdeck could not read, above the skills it could.
import { TriangleAlertIcon } from "@/components/icons"

import { count, type InstalledSkill } from "./model"
import { usePanel } from "./panel-state"

export const skillFile = (skill: Pick<InstalledSkill, "directory">) =>
  `${skill.directory}${skill.directory.includes("\\") ? "\\" : "/"}SKILL.md`

const reason = (code: string) => (code === "EACCES" || code === "EPERM" ? `permission denied, ${code}` : code)

export function UnreadableSkills() {
  const { installed } = usePanel()
  const skills = installed.filter((skill) => skill.unreadable)
  if (!skills.length) return null
  return (
    <section
      data-testid="unreadable-skills"
      aria-label="Skill files Packdeck could not read"
      className="mx-[18px] mt-2.5 flex max-h-40 shrink-0 gap-2 overflow-auto rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground"
    >
      <TriangleAlertIcon className="mt-px size-3.5 shrink-0" />
      <div className="min-w-0 flex-1">
        <p>
          <b className="font-semibold">{count(skills.length, "skill file")} could not be read.</b>
          {` Packdeck leaves ${skills.length === 1 ? "this skill" : "these skills"} alone and lists everything else as usual.`}
        </p>
        <ul className="mt-1 flex flex-col gap-0.5 text-foreground">
          {skills.map((skill) => (
            <li key={skill.key} className="[overflow-wrap:anywhere]">
              <span className="font-mono">{skillFile(skill)}</span>
              <span className="text-muted-foreground">{` (${reason(skill.unreadable!)})`}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}
