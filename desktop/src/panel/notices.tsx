// The notices above the screens: an error in full, and anything else the engine said.
import * as React from "react"

import { InfoIcon, TriangleAlertIcon, XIcon } from "@/components/icons"
import { Alert, AlertAction, AlertDescription } from "@/components/ui/alert"

import { COLUMN } from "./home-parts"
import { usePanel } from "./panel-state"
import { IconButton } from "./parts"

// The notices sit in a polite live region, so each Alert gives up its own alert role; a notice keeps its element
// while its words stay the same, so a redraw does not announce it again.
const notice = "notice py-1.5 pl-2.5 text-[13px] has-data-[slot=alert-action]:pr-10 *:[svg]:translate-y-px"
const text = "text min-w-0 whitespace-pre-wrap text-[13px] [overflow-wrap:anywhere] text-current"

export function Notices() {
  const { state, set } = usePanel()
  const settingsError = state.busy || state.unchecked ? undefined : state.data?.settingsError
  const [dismissed, setDismissed] = React.useState<string>()
  React.useEffect(() => setDismissed(undefined), [settingsError])
  // Each saved file Packdeck could not read, with what it cannot do until the file is put right.
  const unread = [
    { file: "switches", error: state.data?.switchesError, until: "Packdeck cannot tell which skills it switched off, and it will not switch a skill or a profile." },
    { file: "profiles", error: state.data?.profilesError, until: "Packdeck cannot show your profiles or tell which are on, and it will not change a profile, a pack or a skill's switch." },
    { file: "state", error: state.data?.stateError, until: "Packdeck cannot tell the agent settings it changed from your own, so it will not switch a profile or a skill that needs them, and Restore settings cannot put them back." },
    { file: "approvals", error: state.data?.approvalsError, until: "Packdeck cannot tell which hooks and tool servers you approved, so it will not save or take back an approval, switch a profile, or make another change that needs them." },
    { file: "disabled-hooks", error: state.data?.stashedHooksError, until: "the hooks Packdeck took out of your settings to switch them off are missing from its lists, and it will not switch another hook off that way. Restore settings cannot put them back." },
  ].filter(({ error }) => error)
  const dismiss = (label: string, onClick: () => void) => (
    <AlertAction className="top-1.5 right-1.5">
      <IconButton label={label} size="icon-xs" variant="ghost" onClick={onClick}><XIcon /></IconButton>
    </AlertAction>
  )
  // A dialog that shows its own refusal keeps it; the same words behind the dialog would say it twice.
  const inDialog = state.addOpen || state.captureProfileOpen || state.refusalsShown.includes(state.error)
  return (
    <div id="messages" aria-live="polite" className={`flex max-h-[35vh] shrink-0 flex-col gap-1.5 overflow-auto pt-3 pb-1 empty:p-0 ${COLUMN}`}>
      {state.error && !inDialog ? (
        <Alert key="error" role={undefined} variant="destructive" className={`${notice} error border-destructive/30 bg-destructive/10`}>
          <TriangleAlertIcon />
          <AlertDescription className={text}>{state.error}</AlertDescription>
          {dismiss("Dismiss error", () => set({ error: "" }))}
        </Alert>
      ) : null}
      {settingsError && settingsError !== dismissed && settingsError !== state.error ? (
        <Alert key="settings" role={undefined} variant="destructive" className={`${notice} error border-destructive/30 bg-destructive/10`}>
          <TriangleAlertIcon />
          <AlertDescription className={text}>{settingsError}</AlertDescription>
          {dismiss("Dismiss settings error", () => setDismissed(settingsError))}
        </Alert>
      ) : null}
      {unread.map(({ file, error, until }) => (
        <Alert key={file} role={undefined} variant="destructive" data-testid={`${file}-error`} className={`${notice} border-destructive/30 bg-destructive/10`}>
          <TriangleAlertIcon />
          <AlertDescription className={text}>
            <b>{`${error}.`}</b>
            {` Until then ${until}`}
          </AlertDescription>
        </Alert>
      ))}
      {state.notice ? (
        <Alert key="notice" role={undefined} className={notice}>
          <InfoIcon />
          <AlertDescription className={text}>{state.notice}</AlertDescription>
          {dismiss("Dismiss notice", () => set({ notice: "" }))}
        </Alert>
      ) : null}
    </div>
  )
}
