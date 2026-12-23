import type { openEngine } from "../src/engine.ts";

type Report = { effects: string[] };

// Every way Packdeck has to switch off skills that lie directly in one agent's skills folder, where each skill's name is
// also its folder's. alone switches one skill; together switches the named ones or, for a pack and for all, every one.
export function switchOffWays(engine: ReturnType<typeof openEngine>, packId: string, harness: "cursor") {
  const item = (name: string) => ({ packId, relativePath: name });
  const alone: Record<string, (name: string) => Report> = {
    "the skill's switch": (name) => engine.toggleInstalledSkill({ ...item(name), enabled: false }),
    "the switch for one agent": (name) => engine.toggleInstalledSkill({ ...item(name), harness, enabled: false }),
    "skill off": (name) => engine.skillSwitch(name, false, packId),
    "skill off --harness": (name) => engine.skillSwitch(name, false, packId, { harness }),
    "skill off --harness all": (name) => engine.toggleInstalledMany({ names: [name], pack: packId, harness: "all", enabled: false }),
    "a switch by path": (name) => engine.skillSwitchMany([{ ...item(name), name, enabled: false }]),
  };
  const together: Record<string, (names: string[]) => Report> = {
    "Disable for the selected skills": (names) => engine.toggleInstalledMany({ items: names.map(item), enabled: false }),
    "Disable for one agent": (names) => engine.toggleInstalledMany({ items: names.map((name) => ({ ...item(name), harness })), enabled: false }),
    "pack off": () => engine.packSwitch(packId, false),
    "Turn off all skills": () => engine.allPacksOff(),
  };
  return { alone, together };
}
