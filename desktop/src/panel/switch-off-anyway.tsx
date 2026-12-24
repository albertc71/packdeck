import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { usePanel, type LinkedSkillOff } from "./panel-state"

// Asked before Packdeck moves a skill's folder that links to another skill. The engine words the warning, so the app and
// the packdeck command say the same.
export function SwitchOffAnyway({ skill }: { skill: LinkedSkillOff }) {
  const { state, set, actions } = usePanel()
  const cancel = () => set({ confirmOff: null })
  const confirm = () => {
    cancel()
    actions.toggleInstalled(skill.pack, skill.path, false, skill.harness, true)
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancel() }}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="font-semibold [overflow-wrap:anywhere]">Switch {skill.name} off anyway?</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{skill.reason}.</DialogDescription>
        </DialogHeader>
        <p className="text-sm text-warning-foreground [overflow-wrap:anywhere]">{skill.warning}</p>
        <DialogFooter>
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button variant="destructive" disabled={state.busy} onClick={confirm}>Switch off anyway</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
