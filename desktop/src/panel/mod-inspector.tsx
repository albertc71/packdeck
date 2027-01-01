// A mod's panel: what mods can do, whether this one is on, and where it is declared. Packdeck only reads that
// declaration, so nothing here changes a mod.
import * as React from "react"

import { nameList } from "./hub-shared"
import { modLine, modsLeftOutOf, type ModRecord } from "./mods-model"
import { Refusal } from "./home-parts"
import { Facts, Missing, PanelShell, Path, Said, SourcePart, StateBox } from "./panel-parts"
import { useMods, usePanel, type ModsRead } from "./panel-state"

const INSTALLED: Record<"on" | "off" | "unknown", [title: string, detail: string]> = {
  on: ["On", "On with its plugin in Claude Code."],
  off: ["Off", "Off with its plugin in Claude Code."],
  unknown: ["On or off is not known", "Packdeck could not check whether its plugin is on in Claude Code."],
}

function ModState({ record, mods }: { record: ModRecord; mods: ModsRead }) {
  const { profiles, profilesError } = usePanel()
  if (record.state !== "left-out") {
    const [title, detail] = INSTALLED[record.state]
    return <StateBox testId="mod-state" title={title} detail={detail} />
  }
  // Profiles Packdeck could not read may hold its pack. None of them holds the mod itself.
  if (profilesError) return <StateBox testId="mod-state" title="Left out of profiles" detail={`${mods.leftOut}.`} />
  const holders = profiles.filter((profile) => modsLeftOutOf(profile, [record]).length).map((profile) => profile.name)
  return <StateBox testId="mod-state" title={holders.length ? `Left out of your ${nameList(holders)} ${holders.length === 1 ? "profile" : "profiles"}` : "No profile uses its pack"} detail={`${mods.leftOut}.`} />
}

export function ModInspector({ modId }: { modId: string }) {
  const mods = useMods()
  const record = mods?.list.find((item) => item.id === modId)
  if (!mods || !record) return mods?.error ? <PanelShell name="Mod not found"><Refusal>{`Packdeck could not look for mods: ${mods.error}`}</Refusal></PanelShell> : <Missing name="Mod not found" what="mod" />
  const { mod } = record
  return (
    <PanelShell name={mod.plugin}>
      <Said>{mods.warning}</Said>
      <ModState record={record} mods={mods} />
      {mod.problem ? <StateBox testId="mod-problem" tone="warn" title={mod.unknown ? "This plugin may hold a mod" : "Packdeck cannot read this mod"} detail={`${modLine(mod)}.`} /> : null}
      {mod.note ? <StateBox testId="mod-note" title="This plugin names more than one mod" detail={`${mod.note}.`} /> : null}
      <div className="mt-4 mb-4 text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
        <Facts rows={[
          ["File", mod.file ? <React.Fragment key="file"><Path>{mod.file}</Path>{mod.notHeld ? <span className="block">Packdeck's copy of the pack does not hold it.</span> : null}</React.Fragment> : null],
          ["Entry", mod.declared ? <Path key="entry">{mod.declared}</Path> : null],
          ["Declared in", mod.declaredIn === "." ? null : <Path key="declared">{mod.declaredIn}</Path>],
        ]} />
      </div>
      <SourcePart packId={record.packId}>
        <Facts rows={[
          ["Plugin", record.pluginId ? <Path key="plugin">{record.pluginId}</Path> : null],
          ["Plugin folder", record.folder === "." ? null : <Path key="folder">{record.folder}</Path>],
        ]} />
      </SourcePart>
    </PanelShell>
  )
}
