import { engineFromEnv } from "./engine.ts";
import { EFFECTS } from "./apply.ts";

export function createPanelRequests(engine = engineFromEnv()) {
  return {
    "packdeck.snapshot": () => ({ packs: engine.list().packs, ...engine.status() }),
    "packdeck.add": ({ source, folders }: { source: string; folders: string[] }) => engine.add(source, folders),
    "packdeck.scan": () => engine.scan(),
    "packdeck.profile.create": ({ name }: { name: string }) => engine.createProfile(name),
    "packdeck.profile.add": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => engine.addToProfile(name, pack, skill),
    "packdeck.profile.remove": ({ name, pack, skill }: { name: string; pack: string; skill?: string }) => engine.removeFromProfile(name, pack, skill),
    "packdeck.pack.remove": ({ pack }: { pack: string }) => { engine.removePack(pack); return { removed: true }; },
    "packdeck.fingerprint": () => engine.fingerprint(),
    "packdeck.profile.switch": ({ name, enabled }: { name: string; enabled: boolean }) => enabled ? engine.on(name) : engine.off(name),
    "packdeck.skill.switch": ({ name, enabled, pack }: { name: string; enabled: boolean; pack: string }) => engine.skillSwitch(name, enabled, pack),
    "packdeck.setting": ({ enabled }: { enabled: boolean }) => engine.setSingleSkillSwitch(enabled),
    "packdeck.read": ({ pack, skill, file }: { pack: string; skill: string; file?: string }) => engine.read(pack, skill, file),
    "packdeck.restore": () => { engine.restore(); return { restored: true, effects: EFFECTS }; },
  };
}
