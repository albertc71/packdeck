import { engineFromEnv } from "./engine.ts";
import { EFFECTS } from "./apply.ts";

export function createPanelApi(engine = engineFromEnv()) {
  return {
    snapshot() {
      return { ...engine.list(), ...engine.status() };
    },
    add(source: string, folders: string[] = []) { return engine.add(source, folders); },
    scan() { return engine.scan(); },
    createProfile(name: string) { return engine.createProfile(name); },
    addToProfile(name: string, pack: string, skill?: string) { return engine.addToProfile(name, pack, skill); },
    removeFromProfile(name: string, pack: string, skill?: string) { return engine.removeFromProfile(name, pack, skill); },
    removePack(pack: string) { engine.removePack(pack); return { removed: true }; },
    fingerprint() { return engine.fingerprint(); },
    profileSwitch(name: string, enabled: boolean) { return enabled ? engine.on(name) : engine.off(name); },
    skillSwitch(name: string, enabled: boolean, pack: string) { return engine.skillSwitch(name, enabled, pack); },
    singleSkillSwitch(enabled: boolean) { return engine.setSingleSkillSwitch(enabled); },
    read(pack: string, skill: string, file?: string) { return engine.read(pack, skill, file); },
    restore() { engine.restore(); return { restored: true, effects: EFFECTS }; },
  };
}
