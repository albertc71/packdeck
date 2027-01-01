// A mod's panel: what mods can do, whether its plugin is on, and where it is declared. Packdeck only reads that
// declaration, so nothing here changes a mod.
import * as React from "react"

import { TriangleAlertIcon } from "@/components/icons"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"

import { MOD_LEFT_OUT, MOD_WARNING } from "../../../src/mod-words"
import { nameList } from "./hub-shared"
import { Refusal } from "./home-parts"
import { MOD_UNSURE, modLine, modPluginLabel, modsLeftOutOf, modState, type ModRecord } from "./mods-model"
import { Facts, Missing, PanelShell, Path, Said, SourcePart, StateBox } from "./panel-parts"
import { useMods, usePanel, type ModsRead } from "./panel-state"

// Says that a list of mods may be short. A profile takes mods from packs alone, so what hid an installed plugin's is not
// named there.
export function ModsUnread({ mods, packsOnly = false, className }: { mods: ModsRead | null; packsOnly?: boolean; className?: string }) {
  const why = !mods ? [] : mods.error ? [`Packdeck could not look for mods: ${mods.error}`] : packsOnly ? [] : mods.unseen
  if (!why.length) return null
  return (
    <div className={className}>
      <Alert variant="warning">
        <TriangleAlertIcon className="size-4" />
        <AlertTitle>A mod may be missing from this list</AlertTitle>
        <AlertDescription className="text-xs [overflow-wrap:anywhere]">{why.map((words) => <div key={words}>{words}</div>)}</AlertDescription>
      </Alert>
    </div>
  )
}

function ModState({ record }: { record: ModRecord }) {
  const { profiles, profilesError } = usePanel()
  if (record.state !== "left-out") {
    const loads = modState(record)
    return <StateBox testId="mod-state" title={modPluginLabel(record)} detail={loads === "on" ? "Claude Code loads the mod with it." : loads === "off" ? "Claude Code does not load the mod." : record.state === "on" ? `${MOD_UNSURE}.` : undefined} />
  }
  // Profiles Packdeck could not read may hold its pack. None of them holds the mod itself.
  const holders = profiles.filter((profile) => modsLeftOutOf(profile, [record]).length).map((profile) => profile.name)
  return <StateBox testId="mod-state" title={profilesError ? modPluginLabel(record) : holders.length ? `Left out of your ${nameList(holders)} ${holders.length === 1 ? "profile" : "profiles"}` : "No profile uses its pack"} detail={`${MOD_LEFT_OUT}.`} />
}

export function ModInspector({ modId }: { modId: string }) {
  const shown = usePanel().state.pluginMods.find((item) => item.id === modId)
  const mods = useMods(!shown)
  const record = shown ?? mods?.list.find((item) => item.id === modId)
  if (!record) {
    return mods?.error ? <PanelShell name="Mod not found"><Refusal>{`Packdeck could not look for mods: ${mods.error}`}</Refusal></PanelShell>
      : mods ? <Missing name="Mod not found" what="mod" />
      : <PanelShell name="Mod"><p className="text-sm text-muted-foreground">Looking for the mod…</p></PanelShell>
  }
  const { mod } = record
  return (
    <PanelShell name={mod.plugin}>
      <Said>{MOD_WARNING}</Said>
      <ModState record={record} />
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
