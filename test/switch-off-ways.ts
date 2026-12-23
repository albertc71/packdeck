import type { openEngine } from "../src/engine.ts";

type Report = { effects: string[] };

// Every way Packdeck has to switch off skills that lie directly in one agent's skills folder, where each skill's name is
// also its folder's. alone switches one skill, and with anyway says that the person saw what that does to a skill that
// links to another; together switches the named ones or, for a pack and for all, every one.
export function switchOffWays(engine: ReturnType<typeof openEngine>, packId: string, harness: "cursor") {
  const item = (name: string) => ({ packId, relativePath: name });
  const alone: Record<string, (name: string, anyway?: boolean) => Report> = {
    "the skill's switch": (name, anyway) => engine.toggleInstalledSkill({ ...item(name), enabled: false, anyway }),
    "the switch for one agent": (name, anyway) => engine.toggleInstalledSkill({ ...item(name), harness, enabled: false, anyway }),
    "skill off": (name, anyway) => engine.skillSwitch(name, false, packId, { anyway }),
    "skill off --harness": (name, anyway) => engine.skillSwitch(name, false, packId, { harness, anyway }),
    "skill off --harness all": (name, anyway) => engine.toggleInstalledMany({ names: [name], pack: packId, harness: "all", enabled: false, anyway }),
    "a switch by path": (name, anyway) => engine.skillSwitchMany([{ ...item(name), name, enabled: false, anyway }]),
  };
  const together: Record<string, (names: string[]) => Report> = {
    "Disable for the selected skills": (names) => engine.toggleInstalledMany({ items: names.map(item), enabled: false }),
    "Disable for one agent": (names) => engine.toggleInstalledMany({ items: names.map((name) => ({ ...item(name), harness })), enabled: false }),
    "pack off": () => engine.packSwitch(packId, false),
    "Turn off all skills": () => engine.allPacksOff(),
  };
  return { alone, together };
}
